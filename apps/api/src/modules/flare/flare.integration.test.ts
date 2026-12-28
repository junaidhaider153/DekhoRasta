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
  RoadFlareCreatedEventSchema,
  RoadFlareResolvedEventSchema,
  ServerToClientEvents,
  TripErrorPayloadSchema,
  TripSnapshotSchema,
  TripStateEventSchema,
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

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

interface FlareRig {
  baseUrl: string;
  config: AppConfig;
  gateway: RealtimeGatewayHandle;
  clients: ClientSocket[];
  connect: (auth: Record<string, unknown>) => Promise<ClientSocket>;
  close: () => Promise<void>;
}

async function startRig(flareRateLimitOverride?: number): Promise<FlareRig> {
  const baseConfig = loadAppConfig();
  const config: AppConfig =
    flareRateLimitOverride !== undefined
      ? {
          ...baseConfig,
          tripPolicy: {
            ...baseConfig.tripPolicy,
            rate_limits: {
              ...baseConfig.tripPolicy.rate_limits,
              flare_create_per_participant_per_minute: flareRateLimitOverride,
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

describe("Durable Road Flares end-to-end (T1.5)", () => {
  const createdRoomIds: string[] = [];
  const rigs: FlareRig[] = [];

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

  it("persists before ack, broadcasts roadflare:created, deduplicates idempotencyKey, hydrates trip:state, and resolves with proper authorization", async () => {
    const rig = await startRig(10);
    rigs.push(rig);
    const prisma = getPrismaClient();

    const roomA = await createRoom(rig.baseUrl, "Flare Convoy A");
    createdRoomIds.push(roomA.roomId);
    const roomB = await createRoom(rig.baseUrl, "Isolated Convoy B");
    createdRoomIds.push(roomB.roomId);

    const traveler1 = await joinRoom(rig.baseUrl, roomA.shortCode!, "Car 2", "TRAVELER");
    const traveler2 = await joinRoom(rig.baseUrl, roomA.shortCode!, "Car 3", "TRAVELER");
    const viewer = await joinRoom(rig.baseUrl, roomA.shortCode!, "Watcher", "VIEWER");

    const creatorSocket = await rig.connect({ token: roomA.sessionToken, roomId: roomA.roomId });
    const t1Socket = await rig.connect({ token: traveler1.sessionToken, roomId: roomA.roomId });
    const t2Socket = await rig.connect({ token: traveler2.sessionToken, roomId: roomA.roomId });
    const viewerSocket = await rig.connect({ token: viewer.sessionToken, roomId: roomA.roomId });
    const roomBSocket = await rig.connect({ token: roomB.sessionToken, roomId: roomB.roomId });

    // 1. VIEWER cannot create a flare
    const viewerAck = (await viewerSocket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: crypto.randomUUID(),
        flareType: "CHAI",
        lat: 31.5,
        lng: 74.3,
      })) as { ok: boolean; error?: string };
    expect(viewerAck.ok).toBe(false);
    expect(viewerAck.error).toBe("FORBIDDEN");

    // 2. Traveler 1 creates CHAI flare -> persisted in DB BEFORE ack + broadcast to roomA only
    const idemKey = crypto.randomUUID();
    const createdBroadcastPromise = waitForEvent<unknown>(
      creatorSocket,
      ServerToClientEvents.ROADFLARE_CREATED
    );
    const roomBNoLeak = expectNoEvent(roomBSocket, ServerToClientEvents.ROADFLARE_CREATED);

    const ack1 = (await t1Socket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: idemKey,
        flareType: "CHAI",
        lat: 31.5204,
        lng: 74.3587,
        note: "Stop at Bhera",
      })) as { ok: boolean; flareId?: string };

    expect(ack1.ok).toBe(true);
    expect(typeof ack1.flareId).toBe("string");

    const broadcastEv = RoadFlareCreatedEventSchema.parse(await createdBroadcastPromise);
    expect(broadcastEv.flare.id).toBe(ack1.flareId);
    expect(broadcastEv.flare.flareType).toBe("CHAI");
    expect(broadcastEv.flare.note).toBe("Stop at Bhera");
    await roomBNoLeak;

    // Verify 15-minute TTL on CHAI flare in Postgres
    const dbFlare = await prisma.roadFlare.findUniqueOrThrow({ where: { id: ack1.flareId! } });
    const ttlMs = dbFlare.expiresAt.getTime() - dbFlare.createdAt.getTime();
    expect(ttlMs).toBeGreaterThan(14 * 60 * 1000);
    expect(ttlMs).toBeLessThan(16 * 60 * 1000);

    // 3. Duplicate idempotencyKey retry -> returns same flareId, NO duplicate row, NO duplicate broadcast
    const noDupBroadcast = expectNoEvent(creatorSocket, ServerToClientEvents.ROADFLARE_CREATED);
    const ackDup = (await t1Socket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: idemKey,
        flareType: "CHAI",
        lat: 31.5204,
        lng: 74.3587,
        note: "Stop at Bhera",
      })) as { ok: boolean; flareId?: string };
    expect(ackDup.ok).toBe(true);
    expect(ackDup.flareId).toBe(ack1.flareId);
    await noDupBroadcast;

    const totalRows = await prisma.roadFlare.count({ where: { roomId: roomA.roomId } });
    expect(totalRows).toBe(1);

    // 4. Insert an already-expired flare directly to verify state hydration excludes expired flares
    const expiredFlare = await prisma.roadFlare.create({
      data: {
        roomId: roomA.roomId,
        participantId: traveler1.participantId,
        idempotencyKey: crypto.randomUUID(),
        flareType: "TRAFFIC",
        lat: 31.51,
        lng: 74.31,
        status: "ACTIVE",
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    // Verify REST GET /state and Socket trip:resync include ONLY active unexpired flare
    const stateRes = await fetch(`${rig.baseUrl}/api/v1/trips/${roomA.roomId}/state`, {
      headers: { Authorization: `Bearer ${roomA.sessionToken}` },
    });
    const restSnap = TripSnapshotSchema.parse(await stateRes.json());
    expect(restSnap.activeFlares.map((f) => f.id)).toEqual([ack1.flareId]);
    expect(restSnap.activeFlares.find((f) => f.id === expiredFlare.id)).toBeUndefined();

    const resyncPromise = waitForEvent<unknown>(t2Socket, ServerToClientEvents.TRIP_STATE);
    t2Socket.emit(ClientToServerEvents.TRIP_RESYNC, {});
    const resyncEv = TripStateEventSchema.parse(await resyncPromise);
    expect(resyncEv.snapshot.activeFlares.map((f) => f.id)).toEqual([ack1.flareId]);

    // 5. Unauthorized traveler 2 & cross-room Room B creator cannot resolve Traveler 1's flare
    const unauthResolveErr = waitForEvent<unknown>(t2Socket, ServerToClientEvents.ERROR);
    t2Socket.emit(ClientToServerEvents.ROADFLARE_RESOLVE, { flareId: ack1.flareId! });
    expect(TripErrorPayloadSchema.parse(await unauthResolveErr).code).toBe("FORBIDDEN");

    const crossRoomErr = waitForEvent<unknown>(roomBSocket, ServerToClientEvents.ERROR);
    roomBSocket.emit(ClientToServerEvents.ROADFLARE_RESOLVE, { flareId: ack1.flareId! });
    expect(TripErrorPayloadSchema.parse(await crossRoomErr).code).toBe("FORBIDDEN");

    // 6. Room Creator CAN resolve Traveler 1's flare -> DB marked RESOLVED + broadcast roadflare:resolved
    const resolvedPromise = waitForEvent<unknown>(
      t1Socket,
      ServerToClientEvents.ROADFLARE_RESOLVED
    );
    creatorSocket.emit(ClientToServerEvents.ROADFLARE_RESOLVE, { flareId: ack1.flareId! });
    const resolvedEv = RoadFlareResolvedEventSchema.parse(await resolvedPromise);
    expect(resolvedEv.flareId).toBe(ack1.flareId);

    const dbResolved = await prisma.roadFlare.findUniqueOrThrow({ where: { id: ack1.flareId! } });
    expect(dbResolved.status).toBe("RESOLVED");
    expect(dbResolved.resolvedAt).not.toBeNull();

    // Resolved flare is excluded from trip:state
    const postResolveRes = await fetch(`${rig.baseUrl}/api/v1/trips/${roomA.roomId}/state`, {
      headers: { Authorization: `Bearer ${roomA.sessionToken}` },
    });
    expect(TripSnapshotSchema.parse(await postResolveRes.json()).activeFlares).toHaveLength(0);
  });

  it("enforces flare rate limiting, EMERGENCY 60m TTL, and FOR SHARE rejection on removed participant or killed room", async () => {
    const rig = await startRig(2);
    rigs.push(rig);
    const prisma = getPrismaClient();

    const room = await createRoom(rig.baseUrl, "Flare Guards Room");
    createdRoomIds.push(room.roomId);
    const traveler = await joinRoom(rig.baseUrl, room.shortCode!, "Car Guard", "TRAVELER");

    const creatorSocket = await rig.connect({ token: room.sessionToken, roomId: room.roomId });
    const travelerSocket = await rig.connect({ token: traveler.sessionToken, roomId: room.roomId });

    // 1. EMERGENCY flare gets 60-minute TTL; 2nd flare succeeds; 3rd within 60s hits RATE_LIMITED
    const emergencyKey = crypto.randomUUID();
    const ack1 = (await travelerSocket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: emergencyKey,
        flareType: "EMERGENCY",
        lat: 31.5,
        lng: 74.3,
      })) as { ok: boolean; flareId?: string };
    expect(ack1.ok).toBe(true);

    const dbEm = await prisma.roadFlare.findUniqueOrThrow({ where: { id: ack1.flareId! } });
    const emTtlMs = dbEm.expiresAt.getTime() - dbEm.createdAt.getTime();
    expect(emTtlMs).toBeGreaterThan(59 * 60 * 1000);
    expect(emTtlMs).toBeLessThan(61 * 60 * 1000);

    const ack2 = (await travelerSocket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: crypto.randomUUID(),
        flareType: "FUEL",
        lat: 31.5,
        lng: 74.3,
      })) as { ok: boolean; flareId?: string };
    expect(ack2.ok).toBe(true);

    // 3rd distinct flare rejected with RATE_LIMITED
    const ack3 = (await travelerSocket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: crypto.randomUUID(),
        flareType: "WAIT_UP",
        lat: 31.5,
        lng: 74.3,
      })) as { ok: boolean; error?: string };
    expect(ack3.ok).toBe(false);
    expect(ack3.error).toBe("RATE_LIMITED");

    // Retrying an ALREADY persisted idempotencyKey still returns ok: true even at rate limit
    const retryExisting = (await travelerSocket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: emergencyKey,
        flareType: "EMERGENCY",
        lat: 31.5,
        lng: 74.3,
      })) as { ok: boolean; flareId?: string };
    expect(retryExisting.ok).toBe(true);
    expect(retryExisting.flareId).toBe(ack1.flareId);

    // 2. Removed participant rejected under FOR SHARE OF r, p
    await prisma.tripParticipant.update({
      where: { id: traveler.participantId },
      data: { status: "REMOVED" },
    });
    const removedAck = (await travelerSocket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: crypto.randomUUID(),
        flareType: "CHAI",
        lat: 31.5,
        lng: 74.3,
      })) as { ok: boolean; error?: string };
    expect(removedAck.ok).toBe(false);
    expect(removedAck.error).toBe("PARTICIPANT_REMOVED");

    // 3. Killed room rejected under FOR SHARE OF r, p
    await prisma.tripRoom.update({
      where: { id: room.roomId },
      data: { status: "KILLED", killedAt: new Date() },
    });
    const killedAck = (await creatorSocket
      .timeout(5000)
      .emitWithAck(ClientToServerEvents.ROADFLARE_CREATE, {
        idempotencyKey: crypto.randomUUID(),
        flareType: "CHAI",
        lat: 31.5,
        lng: 74.3,
      })) as { ok: boolean; error?: string };
    expect(killedAck.ok).toBe(false);
    expect(killedAck.error).toBe("TRIP_ENDED");
  });
});
