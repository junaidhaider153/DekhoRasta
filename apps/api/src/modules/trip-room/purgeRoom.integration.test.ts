import crypto from "node:crypto";
import dotenv from "dotenv";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientToServerEvents,
  CreateTripResponseSchema,
  ErrorEnvelopeSchema,
  JoinTripResponseSchema,
  ServerToClientEvents,
  TripTerminalEventSchema,
} from "@rastalive/contracts";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadAppConfig, type AppConfig } from "../../config";
import { closeDatabaseClient, getPgPool, getPrismaClient } from "../../db/prisma";
import {
  attachRealtimeGateway,
  type RealtimeGatewayHandle,
} from "../realtime/realtimeGateway";
import { purgeRoom } from "./purgeRoom";
import { runRoomSweepOnce } from "./roomSweeper";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

interface PurgeRig {
  baseUrl: string;
  config: AppConfig;
  gateway: RealtimeGatewayHandle;
  clients: ClientSocket[];
  connect: (auth: Record<string, unknown>) => Promise<ClientSocket>;
  close: () => Promise<void>;
}

async function startRig(): Promise<PurgeRig> {
  const baseConfig = loadAppConfig();
  const config: AppConfig = {
    ...baseConfig,
    tripPolicy: {
      ...baseConfig.tripPolicy,
      rate_limits: {
        ...baseConfig.tripPolicy.rate_limits,
        location_update_max_per_participant_per_10s: 30,
      },
    },
  };

  let gateway: RealtimeGatewayHandle | null = null;
  const app = createApp({
    corsOrigin: config.env.corsOrigin,
    config,
    getPurgeNotifier: () => gateway,
  });
  const server = http.createServer(app);
  gateway = attachRealtimeGateway(server, { config, getPrisma: getPrismaClient });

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
      for (const c of clients) c.disconnect();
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

async function createRoom(baseUrl: string, title: string) {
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

async function joinRoom(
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

describe("Unified purgeRoom(), Kill/Complete REST, sweeper, and UPSERT-vs-purge race (T1.6)", () => {
  const createdRoomIds: string[] = [];
  const rigs: PurgeRig[] = [];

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

  it("enforces CREATOR-only 403 on Kill/Complete and atomically purges data, broadcasts trip:killed, and disconnects sockets", async () => {
    const rig = await startRig();
    rigs.push(rig);
    const prisma = getPrismaClient();
    const pool = getPgPool();

    const room = await createRoom(rig.baseUrl, "Kill Room Test");
    createdRoomIds.push(room.roomId);
    const otherRoom = await createRoom(rig.baseUrl, "Cross Room Target");
    createdRoomIds.push(otherRoom.roomId);

    const traveler = await joinRoom(rig.baseUrl, room.shortCode!, "Car 2", "TRAVELER");
    const viewer = await joinRoom(rig.baseUrl, room.shortCode!, "Viewer", "VIEWER");

    // 1. Non-creator TRAVELER, VIEWER, and cross-room CREATOR receive 403 FORBIDDEN
    const travelerEndRes = await fetch(`${rig.baseUrl}/api/v1/trips/${room.roomId}/end`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${traveler.sessionToken}`,
      },
      body: JSON.stringify({ action: "KILL" }),
    });
    expect(travelerEndRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await travelerEndRes.json()).error.code).toBe("FORBIDDEN");

    const viewerEndRes = await fetch(`${rig.baseUrl}/api/v1/trips/${room.roomId}/end`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${viewer.sessionToken}`,
      },
      body: JSON.stringify({ action: "COMPLETE" }),
    });
    expect(viewerEndRes.status).toBe(403);

    const crossEndRes = await fetch(`${rig.baseUrl}/api/v1/trips/${otherRoom.roomId}/end`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${room.sessionToken}`,
      },
      body: JSON.stringify({ action: "KILL" }),
    });
    expect(crossEndRes.status).toBe(403);

    // 2. Connect sockets, persist a live_location and a road_flare
    const creatorSocket = await rig.connect({ token: room.sessionToken, roomId: room.roomId });
    const travelerSocket = await rig.connect({
      token: traveler.sessionToken,
      roomId: room.roomId,
    });

    const locPromise = waitForEvent<unknown>(creatorSocket, ServerToClientEvents.TRIP_LOCATION);
    travelerSocket.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.52,
      lng: 74.35,
      accuracyM: 12,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    await locPromise;

    const flareAck = (await travelerSocket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: crypto.randomUUID(),
        flareType: "CHAI",
        lat: 31.52,
        lng: 74.35,
      })) as { ok: boolean };
    expect(flareAck.ok).toBe(true);

    // 3. Creator executes KILL -> broadcasts trip:killed + forcibly disconnects sockets + wipes DB
    const killedEventPromise = waitForEvent<unknown>(
      travelerSocket,
      ServerToClientEvents.TRIP_KILLED
    );
    const disconnectPromise = waitForEvent<string>(travelerSocket, "disconnect");

    const killRes = await fetch(`${rig.baseUrl}/api/v1/trips/${room.roomId}/end`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${room.sessionToken}`,
      },
      body: JSON.stringify({ action: "KILL" }),
    });
    expect(killRes.status).toBe(200);
    const killBody = (await killRes.json()) as { status: string };
    expect(killBody.status).toBe("KILLED");

    const killedEv = TripTerminalEventSchema.parse(await killedEventPromise);
    expect(killedEv.reason).toBe("KILLED");
    await disconnectPromise;
    expect(travelerSocket.connected).toBe(false);

    // Verify DB purge completeness
    const dbRoom = await prisma.tripRoom.findUniqueOrThrow({ where: { id: room.roomId } });
    expect(dbRoom.status).toBe("KILLED");
    expect(dbRoom.shortCode).toBeNull();
    expect(dbRoom.title).toBe("Ended trip");
    expect(dbRoom.killedAt).not.toBeNull();

    const locCount = await pool.query(
      "SELECT COUNT(*)::int AS c FROM live_locations WHERE room_id = $1::uuid",
      [room.roomId]
    );
    expect(locCount.rows[0]?.c).toBe(0);

    const flareCount = await prisma.roadFlare.count({ where: { roomId: room.roomId } });
    expect(flareCount).toBe(0);

    const unrevokedInvites = await prisma.tripInvite.count({
      where: { roomId: room.roomId, revokedAt: null },
    });
    expect(unrevokedInvites).toBe(0);

    const auditEvents = await prisma.roomAuditEvent.findMany({
      where: { roomId: room.roomId, action: "ROOM_KILLED" },
    });
    expect(auditEvents).toHaveLength(1);

    // Subsequent GET /state returns 410 TRIP_ENDED
    const afterKillState = await fetch(`${rig.baseUrl}/api/v1/trips/${room.roomId}/state`, {
      headers: { Authorization: `Bearer ${room.sessionToken}` },
    });
    expect(afterKillState.status).toBe(410);
  });

  it("handles COMPLETE action cleanly broadcasting trip:ended and releasing short_code", async () => {
    const rig = await startRig();
    rigs.push(rig);
    const prisma = getPrismaClient();

    const room = await createRoom(rig.baseUrl, "Complete Room Test");
    createdRoomIds.push(room.roomId);
    const traveler = await joinRoom(rig.baseUrl, room.shortCode!, "Car 2", "TRAVELER");
    const travelerSocket = await rig.connect({
      token: traveler.sessionToken,
      roomId: room.roomId,
    });

    const endedEvPromise = waitForEvent<unknown>(travelerSocket, ServerToClientEvents.TRIP_ENDED);
    const discPromise = waitForEvent<string>(travelerSocket, "disconnect");

    const res = await fetch(`${rig.baseUrl}/api/v1/trips/${room.roomId}/end`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${room.sessionToken}`,
      },
      body: JSON.stringify({ action: "COMPLETE" }),
    });
    expect(res.status).toBe(200);
    const endedEv = TripTerminalEventSchema.parse(await endedEvPromise);
    expect(endedEv.reason).toBe("COMPLETED");
    await discPromise;

    const dbRoom = await prisma.tripRoom.findUniqueOrThrow({ where: { id: room.roomId } });
    expect(dbRoom.status).toBe("COMPLETED");
    expect(dbRoom.shortCode).toBeNull();
    expect(dbRoom.completedAt).not.toBeNull();
  });

  it("sweeps expired active rooms via purgeRoom() and hard-deletes >24h tombstones while keeping <24h tombstones", async () => {
    const rig = await startRig();
    rigs.push(rig);
    const prisma = getPrismaClient();
    const pool = getPgPool();

    // 1. Overdue active room (with connected socket + live_location)
    const overdueRoom = await createRoom(rig.baseUrl, "Overdue Active Room");
    createdRoomIds.push(overdueRoom.roomId);
    const overdueSocket = createClient(rig.baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { token: overdueRoom.sessionToken, roomId: overdueRoom.roomId },
    });
    rig.clients.push(overdueSocket);
    // Wait for initial trip:state hydration BEFORE backdating expiresAt so on-connect check completes cleanly.
    await waitForEvent<unknown>(overdueSocket, ServerToClientEvents.TRIP_STATE);

    await pool.query(
      `INSERT INTO live_locations (participant_id, room_id, lat, lng, geom, accuracy_m, sequence, captured_at)
       VALUES ($1::uuid, $2::uuid, 31.5, 74.3, ST_SetSRID(ST_MakePoint(74.3, 31.5), 4326)::geography, 10, 1, NOW())`,
      [overdueRoom.participantId, overdueRoom.roomId]
    );
    await prisma.tripRoom.update({
      where: { id: overdueRoom.roomId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    // 2. Old tombstone (>24h ago) -> must be hard-deleted
    const oldTombstone = await prisma.tripRoom.create({
      data: {
        mode: "CONVOY",
        title: "Ended trip",
        shortCode: null,
        status: "KILLED",
        expiresAt: new Date(Date.now() - 30 * 60 * 60 * 1000),
        killedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      },
    });
    createdRoomIds.push(oldTombstone.id);

    // 3. Fresh tombstone (<24h ago) -> must be preserved
    const freshTombstone = await prisma.tripRoom.create({
      data: {
        mode: "CONVOY",
        title: "Ended trip",
        shortCode: null,
        status: "COMPLETED",
        expiresAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        completedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      },
    });
    createdRoomIds.push(freshTombstone.id);

    const expiredEvPromise = waitForEvent<unknown>(overdueSocket, ServerToClientEvents.TRIP_ENDED);
    const discPromise = waitForEvent<string>(overdueSocket, "disconnect");

    const stats = await runRoomSweepOnce({
      getPrisma: getPrismaClient,
      tombstoneHours: 24,
      notifier: rig.gateway,
    });

    expect(stats.expiredCount).toBeGreaterThanOrEqual(1);
    expect(stats.hardDeletedCount).toBeGreaterThanOrEqual(1);

    const expiredEv = TripTerminalEventSchema.parse(await expiredEvPromise);
    expect(expiredEv.reason).toBe("EXPIRED");
    await discPromise;

    const sweptOverdue = await prisma.tripRoom.findUniqueOrThrow({
      where: { id: overdueRoom.roomId },
    });
    expect(sweptOverdue.status).toBe("EXPIRED");
    expect(sweptOverdue.shortCode).toBeNull();

    const overdueLocs = await pool.query(
      "SELECT COUNT(*)::int AS c FROM live_locations WHERE room_id = $1::uuid",
      [overdueRoom.roomId]
    );
    expect(overdueLocs.rows[0]?.c).toBe(0);

    // Old >24h tombstone gone; fresh <24h tombstone preserved
    expect(await prisma.tripRoom.findUnique({ where: { id: oldTombstone.id } })).toBeNull();
    expect(await prisma.tripRoom.findUnique({ where: { id: freshTombstone.id } })).not.toBeNull();
  });

  it("serializes concurrent location:update UPSERTs against purgeRoom() leaving 0 live_locations rows", async () => {
    const rig = await startRig();
    rigs.push(rig);
    const pool = getPgPool();

    const room = await createRoom(rig.baseUrl, "Race Condition Room");
    createdRoomIds.push(room.roomId);
    const t1 = await joinRoom(rig.baseUrl, room.shortCode!, "Racer 1", "TRAVELER");
    const t2 = await joinRoom(rig.baseUrl, room.shortCode!, "Racer 2", "TRAVELER");

    const actors = [
      { participantId: room.participantId, roomId: room.roomId, role: "CREATOR" as const },
      { participantId: t1.participantId, roomId: room.roomId, role: "TRAVELER" as const },
      { participantId: t2.participantId, roomId: room.roomId, role: "TRAVELER" as const },
    ];

    // Fire 6 concurrent location UPSERTs simultaneously with purgeRoom("KILLED")
    const ops: Array<Promise<unknown>> = [
      ...actors.flatMap((actor, idx) => [
        rig.gateway.locationService.handleLocationUpdate(actor, {
          lat: 31.5 + idx * 0.01,
          lng: 74.3 + idx * 0.01,
          accuracyM: 10,
          capturedAt: new Date().toISOString(),
          sequence: 1,
        }),
        rig.gateway.locationService.handleLocationUpdate(actor, {
          lat: 31.51 + idx * 0.01,
          lng: 74.31 + idx * 0.01,
          accuracyM: 10,
          capturedAt: new Date().toISOString(),
          sequence: 2,
        }),
      ]),
      purgeRoom({
        getPrisma: getPrismaClient,
        roomId: room.roomId,
        reason: "KILLED",
        actorId: room.participantId,
        notifier: rig.gateway,
      }),
    ];

    await Promise.all(ops);

    const remaining = await pool.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM live_locations WHERE room_id = $1::uuid",
      [room.roomId]
    );
    expect(remaining.rows[0]?.c).toBe(0);
  });
});
