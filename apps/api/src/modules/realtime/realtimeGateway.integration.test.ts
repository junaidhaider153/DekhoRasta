import crypto from "node:crypto";
import dotenv from "dotenv";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientToServerEvents,
  CreateTripResponseSchema,
  JoinTripResponseSchema,
  LocationClearedEventSchema,
  ParticipantStatusEventSchema,
  ServerToClientEvents,
  TripErrorPayloadSchema,
  TripLocationEventSchema,
  TripStateEventSchema,
} from "@rastalive/contracts";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadAppConfig, type AppConfig } from "../../config";
import { closeDatabaseClient, getPgPool, getPrismaClient } from "../../db/prisma";
import { signParticipantJwt } from "../participant/sessionJwt";
import { attachRealtimeGateway, type RealtimeGatewayHandle } from "./realtimeGateway";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

interface RealtimeRig {
  baseUrl: string;
  config: AppConfig;
  gateway: RealtimeGatewayHandle;
  clients: ClientSocket[];
  connect: (auth: Record<string, unknown>) => Promise<ClientSocket>;
  close: () => Promise<void>;
}

async function startRig(rateLimitOverride?: number): Promise<RealtimeRig> {
  const baseConfig = loadAppConfig();
  const config: AppConfig =
    rateLimitOverride !== undefined
      ? {
          ...baseConfig,
          tripPolicy: {
            ...baseConfig.tripPolicy,
            rate_limits: {
              ...baseConfig.tripPolicy.rate_limits,
              location_update_max_per_participant_per_10s: rateLimitOverride,
            },
          },
        }
      : baseConfig;

  const app = createApp({ corsOrigin: config.env.corsOrigin, config });
  const server = http.createServer(app);
  const gateway = attachRealtimeGateway(server, { config, getPrisma: getPrismaClient });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const clients: ClientSocket[] = [];

  const connect = (auth: Record<string, unknown>): Promise<ClientSocket> =>
    new Promise((resolve, reject) => {
      const client = createClient(baseUrl, {
        transports: ["websocket"],
        reconnection: false,
        auth,
      });
      clients.push(client);
      client.once("connect", () => resolve(client));
      client.once("connect_error", (err) => reject(err));
    });

  return {
    baseUrl,
    config,
    gateway,
    clients,
    connect,
    close: async () => {
      for (const c of clients) {
        c.disconnect();
      }
      await gateway.close();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`Timed out waiting for event "${event}"`));
    }, timeoutMs);
    const onEvent = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, onEvent);
  });
}

function expectNoEvent(socket: ClientSocket, event: string, windowMs = 350): Promise<void> {
  return new Promise((resolve, reject) => {
    const onEvent = () => {
      clearTimeout(timer);
      reject(new Error(`Unexpectedly received event "${event}"`));
    };
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      resolve();
    }, windowMs);
    socket.once(event, onEvent);
  });
}

async function createRoomViaRest(baseUrl: string, title: string) {
  const res = await fetch(`${baseUrl}/api/v1/trips`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "CONVOY",
      title,
      creatorDisplayName: "Creator",
      vehicleType: "CAR",
      ttlHours: 2,
    }),
  });
  expect(res.status).toBe(201);
  return CreateTripResponseSchema.parse(await res.json());
}

async function joinRoomViaRest(
  baseUrl: string,
  shortCode: string,
  displayName: string,
  requestedRole: "TRAVELER" | "VIEWER" = "TRAVELER"
) {
  const res = await fetch(`${baseUrl}/api/v1/trips/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      shortCode,
      displayName,
      requestedRole,
      vehicleType: "CAR",
    }),
  });
  expect(res.status).toBe(200);
  return JoinTripResponseSchema.parse(await res.json());
}

describe("Authenticated Socket.IO Gateway & Guarded PostGIS UPSERT (T1.3)", () => {
  const createdRoomIds: string[] = [];
  const rigs: RealtimeRig[] = [];

  afterEach(async () => {
    while (rigs.length > 0) {
      const r = rigs.pop();
      if (r) await r.close();
    }
    if (createdRoomIds.length > 0) {
      const ids = createdRoomIds.splice(0, createdRoomIds.length);
      const pool = getPgPool();
      await pool.query("DELETE FROM trip_rooms WHERE id = ANY($1::uuid[])", [ids]);
    }
  });

  afterAll(async () => {
    await closeDatabaseClient();
  });

  it("authenticates JWT handshake, enforces cross-room/expired/removed rejection, and emits trip:state + presence", async () => {
    const rig = await startRig();
    rigs.push(rig);
    const prisma = getPrismaClient();

    expect(rig.gateway.io.engine.opts.maxHttpBufferSize).toBe(10_000);

    const roomA = await createRoomViaRest(rig.baseUrl, "Realtime Auth Room A");
    createdRoomIds.push(roomA.roomId);
    const roomB = await createRoomViaRest(rig.baseUrl, "Realtime Auth Room B");
    createdRoomIds.push(roomB.roomId);

    // 1. Missing/invalid/expired/cross-room JWTs rejected
    await expect(rig.connect({})).rejects.toThrow("UNAUTHORIZED");
    await expect(rig.connect({ token: "not-a-jwt" })).rejects.toThrow("UNAUTHORIZED");

    const expiredJwt = await signParticipantJwt(
      {
        participantId: roomA.participantId,
        roomId: roomA.roomId,
        role: "CREATOR",
        expiresAt: new Date(Date.now() - 10_000),
      },
      rig.config.env.sessionJwtSecret
    );
    await expect(rig.connect({ token: expiredJwt })).rejects.toThrow("UNAUTHORIZED");
    await expect(
      rig.connect({ token: roomA.sessionToken, roomId: roomB.roomId })
    ).rejects.toThrow("FORBIDDEN");

    // 2. Valid Creator connects and receives trip:state with shortCode visible
    const creatorClient = createClient(rig.baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { token: roomA.sessionToken, roomId: roomA.roomId },
    });
    rig.clients.push(creatorClient);
    const creatorStateRaw = await waitForEvent<unknown>(
      creatorClient,
      ServerToClientEvents.TRIP_STATE
    );
    const creatorState = TripStateEventSchema.parse(creatorStateRaw);
    expect(creatorState.roomId).toBe(roomA.roomId);
    expect(creatorState.snapshot.shortCode).toBe(roomA.shortCode);
    expect(creatorClient.recovered).toBeFalsy();

    // 3. Traveler joins and connects -> receives trip:state (shortCode: null); Creator sees participant:status online
    const traveler = await joinRoomViaRest(rig.baseUrl, roomA.shortCode!, "Car B", "TRAVELER");
    // Mark offline first so connect transitions offline -> online cleanly
    await prisma.tripParticipant.update({
      where: { id: traveler.participantId },
      data: { isOnline: false },
    });

    const onlineStatusPromise = waitForEvent<unknown>(
      creatorClient,
      ServerToClientEvents.PARTICIPANT_STATUS
    );
    const travelerClient = createClient(rig.baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { token: traveler.sessionToken, roomId: roomA.roomId },
    });
    rig.clients.push(travelerClient);

    const travelerState = TripStateEventSchema.parse(
      await waitForEvent<unknown>(travelerClient, ServerToClientEvents.TRIP_STATE)
    );
    expect(travelerState.snapshot.shortCode).toBeNull();

    const onlineStatus = ParticipantStatusEventSchema.parse(await onlineStatusPromise);
    expect(onlineStatus.participantId).toBe(traveler.participantId);
    expect(onlineStatus.isOnline).toBe(true);

    // 4. Disconnect emits participant:status offline
    const offlineStatusPromise = waitForEvent<unknown>(
      creatorClient,
      ServerToClientEvents.PARTICIPANT_STATUS
    );
    travelerClient.disconnect();
    const offlineStatus = ParticipantStatusEventSchema.parse(await offlineStatusPromise);
    expect(offlineStatus.participantId).toBe(traveler.participantId);
    expect(offlineStatus.isOnline).toBe(false);

    // 5. Removed participant & killed room rejected on handshake
    await prisma.tripParticipant.update({
      where: { id: traveler.participantId },
      data: { status: "REMOVED" },
    });
    await expect(
      rig.connect({ token: traveler.sessionToken, roomId: roomA.roomId })
    ).rejects.toThrow("PARTICIPANT_REMOVED");

    await prisma.tripRoom.update({
      where: { id: roomB.roomId },
      data: { status: "KILLED", killedAt: new Date() },
    });
    await expect(
      rig.connect({ token: roomB.sessionToken, roomId: roomB.roomId })
    ).rejects.toThrow("TRIP_ENDED");
  });

  it("persists PostGIS geom on location:update, preserves captured_at on heartbeat/>80m, drops stale seq, enforces viewer role & location:stop, and isolates rooms", async () => {
    const rig = await startRig(20);
    rigs.push(rig);
    const pool = getPgPool();

    const roomA = await createRoomViaRest(rig.baseUrl, "Geo Sync Room A");
    createdRoomIds.push(roomA.roomId);
    const roomB = await createRoomViaRest(rig.baseUrl, "Isolated Room B");
    createdRoomIds.push(roomB.roomId);

    const traveler = await joinRoomViaRest(rig.baseUrl, roomA.shortCode!, "Car 2", "TRAVELER");
    const viewer = await joinRoomViaRest(rig.baseUrl, roomA.shortCode!, "Home Viewer", "VIEWER");

    const creatorClient = await rig.connect({ token: roomA.sessionToken, roomId: roomA.roomId });
    const travelerClient = await rig.connect({
      token: traveler.sessionToken,
      roomId: roomA.roomId,
    });
    const viewerClient = await rig.connect({ token: viewer.sessionToken, roomId: roomA.roomId });
    const roomBClient = await rig.connect({ token: roomB.sessionToken, roomId: roomB.roomId });

    // 1. VIEWER cannot broadcast location:update
    const viewerErr = waitForEvent<unknown>(viewerClient, ServerToClientEvents.ERROR);
    viewerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.5,
      lng: 74.3,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    expect(TripErrorPayloadSchema.parse(await viewerErr).code).toBe("FORBIDDEN");

    // 2. Pre-fix heartbeatOnly rejected
    const preHbErr = waitForEvent<unknown>(travelerClient, ServerToClientEvents.ERROR);
    travelerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 0,
      lng: 0,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
      heartbeatOnly: true,
    });
    expect(TripErrorPayloadSchema.parse(await preHbErr).code).toBe("VALIDATION_ERROR");

    // 3. Valid fix persists PostGIS geom & broadcasts to roomA peers ONLY (not roomB, not echoed)
    const initialCapturedAt = new Date(Date.now() - 4000).toISOString();
    const creatorLocPromise = waitForEvent<unknown>(
      creatorClient,
      ServerToClientEvents.TRIP_LOCATION
    );
    const roomBNoLeak = expectNoEvent(roomBClient, ServerToClientEvents.TRIP_LOCATION);
    const noEcho = expectNoEvent(travelerClient, ServerToClientEvents.TRIP_LOCATION);

    travelerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.5204,
      lng: 74.3587,
      accuracyM: 12,
      speedMps: 14.2,
      headingDeg: 85,
      batteryPct: 80,
      capturedAt: initialCapturedAt,
      sequence: 2,
    });

    const broadcasted = TripLocationEventSchema.parse(await creatorLocPromise);
    expect(broadcasted.location.participantId).toBe(traveler.participantId);
    expect(broadcasted.location.lat).toBe(31.5204);
    expect(broadcasted.location.capturedAt).toBe(initialCapturedAt);
    await roomBNoLeak;
    await noEcho;

    // Verify PostGIS geography geom stored accurately in Postgres
    const dbRow1 = await pool.query<{
      lat: number;
      lng: number;
      geom_lat: number;
      geom_lng: number;
      captured_at: Date;
      sequence: number;
    }>(
      `SELECT lat, lng, ST_Y(geom::geometry) AS geom_lat, ST_X(geom::geometry) AS geom_lng, captured_at, sequence
       FROM live_locations
       WHERE participant_id = $1::uuid`,
      [traveler.participantId]
    );
    expect(dbRow1.rows).toHaveLength(1);
    expect(dbRow1.rows[0]?.geom_lat).toBeCloseTo(31.5204, 5);
    expect(dbRow1.rows[0]?.geom_lng).toBeCloseTo(74.3587, 5);
    expect(dbRow1.rows[0]?.captured_at.toISOString()).toBe(initialCapturedAt);

    // 4. Subsequent heartbeatOnly AND >80m fix preserve coords, geom, and captured_at in Postgres
    const hbBroadcastPromise = waitForEvent<unknown>(
      creatorClient,
      ServerToClientEvents.TRIP_LOCATION
    );
    travelerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 10.0,
      lng: 20.0,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 3,
      heartbeatOnly: true,
    });
    const hbBroadcast = TripLocationEventSchema.parse(await hbBroadcastPromise);
    expect(hbBroadcast.location.lat).toBe(31.5204);
    expect(hbBroadcast.location.capturedAt).toBe(initialCapturedAt);

    const badAccPromise = waitForEvent<unknown>(creatorClient, ServerToClientEvents.TRIP_LOCATION);
    travelerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 32.9,
      lng: 75.9,
      accuracyM: 150,
      capturedAt: new Date().toISOString(),
      sequence: 4,
    });
    const badAccBroadcast = TripLocationEventSchema.parse(await badAccPromise);
    expect(badAccBroadcast.location.lat).toBe(31.5204);
    expect(badAccBroadcast.location.capturedAt).toBe(initialCapturedAt);

    const dbRowAfterHb = await pool.query<{
      lat: number;
      lng: number;
      captured_at: Date;
      sequence: number;
    }>(
      `SELECT lat, lng, captured_at, sequence FROM live_locations WHERE participant_id = $1::uuid`,
      [traveler.participantId]
    );
    expect(dbRowAfterHb.rows[0]?.lat).toBe(31.5204);
    expect(dbRowAfterHb.rows[0]?.lng).toBe(74.3587);
    expect(dbRowAfterHb.rows[0]?.captured_at.toISOString()).toBe(initialCapturedAt);
    expect(dbRowAfterHb.rows[0]?.sequence).toBe(4);

    // 5. Out-of-order sequence dropped
    const staleSeqErr = waitForEvent<unknown>(travelerClient, ServerToClientEvents.ERROR);
    travelerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.6,
      lng: 74.4,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 3,
    });
    expect(TripErrorPayloadSchema.parse(await staleSeqErr).code).toBe("VALIDATION_ERROR");

    // 6. trip:resync returns fresh snapshot with persisted location
    const resyncPromise = waitForEvent<unknown>(creatorClient, ServerToClientEvents.TRIP_STATE);
    creatorClient.emit(ClientToServerEvents.TRIP_RESYNC, {});
    const resyncState = TripStateEventSchema.parse(await resyncPromise);
    const travelerInSnap = resyncState.snapshot.participants.find(
      (p) => p.id === traveler.participantId
    );
    expect(travelerInSnap?.location?.lat).toBe(31.5204);

    // 7. location:stop deletes live_locations row & broadcasts trip:location-cleared
    const clearedPromise = waitForEvent<unknown>(
      creatorClient,
      ServerToClientEvents.LOCATION_CLEARED
    );
    travelerClient.emit(ClientToServerEvents.LOCATION_STOP);
    const cleared = LocationClearedEventSchema.parse(await clearedPromise);
    expect(cleared.participantId).toBe(traveler.participantId);

    const remainingRows = await pool.query(
      `SELECT 1 FROM live_locations WHERE participant_id = $1::uuid`,
      [traveler.participantId]
    );
    expect(remainingRows.rows).toHaveLength(0);
  });

  it("enforces rate limiting and FOR SHARE guard rejecting updates after room kill or participant removal", async () => {
    const rig = await startRig(2);
    rigs.push(rig);
    const prisma = getPrismaClient();
    const pool = getPgPool();

    const room = await createRoomViaRest(rig.baseUrl, "Guard & RateLimit Room");
    createdRoomIds.push(room.roomId);
    const traveler = await joinRoomViaRest(rig.baseUrl, room.shortCode!, "Car Rate", "TRAVELER");

    const creatorClient = await rig.connect({ token: room.sessionToken, roomId: room.roomId });
    const travelerClient = await rig.connect({
      token: traveler.sessionToken,
      roomId: room.roomId,
    });

    // 1. Rate limit: 2 allowed in 10s, 3rd rejected with RATE_LIMITED
    const loc1 = waitForEvent<unknown>(creatorClient, ServerToClientEvents.TRIP_LOCATION);
    travelerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.5,
      lng: 74.3,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    await loc1;

    const loc2 = waitForEvent<unknown>(creatorClient, ServerToClientEvents.TRIP_LOCATION);
    travelerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.501,
      lng: 74.301,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 2,
    });
    await loc2;

    const rateErr = waitForEvent<unknown>(travelerClient, ServerToClientEvents.ERROR);
    travelerClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.502,
      lng: 74.302,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 3,
    });
    expect(TripErrorPayloadSchema.parse(await rateErr).code).toBe("RATE_LIMITED");

    // 2. FOR SHARE guard rejects update after participant is REMOVED (and leaves zero rows)
    const creator2 = await joinRoomViaRest(rig.baseUrl, room.shortCode!, "Car Removed", "TRAVELER");
    const removedClient = await rig.connect({
      token: creator2.sessionToken,
      roomId: room.roomId,
    });
    await prisma.tripParticipant.update({
      where: { id: creator2.participantId },
      data: { status: "REMOVED" },
    });
    const removedErr = waitForEvent<unknown>(removedClient, ServerToClientEvents.ERROR);
    removedClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.51,
      lng: 74.31,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    expect(TripErrorPayloadSchema.parse(await removedErr).code).toBe("PARTICIPANT_REMOVED");

    const removedLocRows = await pool.query(
      `SELECT 1 FROM live_locations WHERE participant_id = $1::uuid`,
      [creator2.participantId]
    );
    expect(removedLocRows.rows).toHaveLength(0);

    // 3. FOR SHARE guard rejects update after room is KILLED (and leaves zero rows)
    await pool.query(`DELETE FROM live_locations WHERE room_id = $1::uuid`, [room.roomId]);
    await prisma.tripRoom.update({
      where: { id: room.roomId },
      data: { status: "KILLED", killedAt: new Date() },
    });

    const killedErr = waitForEvent<unknown>(creatorClient, ServerToClientEvents.ERROR);
    creatorClient.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.52,
      lng: 74.32,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    expect(TripErrorPayloadSchema.parse(await killedErr).code).toBe("TRIP_ENDED");

    const killedLocRows = await pool.query(
      `SELECT 1 FROM live_locations WHERE room_id = $1::uuid`,
      [room.roomId]
    );
    expect(killedLocRows.rows).toHaveLength(0);

    // Suppress unused import warning if needed
    expect(crypto.randomUUID()).toHaveLength(36);
  });
});
