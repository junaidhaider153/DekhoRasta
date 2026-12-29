import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientToServerEvents,
  CreateInviteResponseSchema,
  CreateTripResponseSchema,
  ErrorEnvelopeSchema,
  GuidePinCreatedEventSchema,
  GuidePinExpiredEventSchema,
  JoinTripResponseSchema,
  ServerToClientEvents,
  TripSnapshotSchema,
  TripStateEventSchema,
} from "@rastalive/contracts";
import dotenv from "dotenv";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadAppConfig, type AppConfig } from "../../config";
import { closeDatabaseClient, getPrismaClient } from "../../db/prisma";
import {
  attachRealtimeGateway,
  type RealtimeGatewayHandle,
} from "../realtime/realtimeGateway";
import { purgeRoom } from "../trip-room/purgeRoom";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

function extractInviteTokenFromUrl(inviteUrl: string): string {
  const parsed = new URL(inviteUrl);
  const params = new URLSearchParams(parsed.hash.slice(1));
  const token = params.get("t");
  if (!token) throw new Error("Missing #t= token in inviteUrl");
  return token;
}

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 8_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function emitGuidePinCreate(
  socket: ClientSocket,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; pinId?: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for guidepin ack")), 8_000);
    socket.emit(
      ClientToServerEvents.GUIDEPIN_CREATE,
      payload,
      (res: { ok: boolean; pinId?: string; error?: string }) => {
        clearTimeout(timer);
        resolve(res);
      }
    );
  });
}

describe("GUIDE_ME mode & durable Guide Pins end-to-end (T1.11)", () => {
  let config: AppConfig;
  let server: http.Server;
  let gateway: RealtimeGatewayHandle;
  let baseUrl: string;
  const createdRoomIds: string[] = [];
  const openSockets: ClientSocket[] = [];

  function connectSocket(token: string, roomId: string): ClientSocket {
    const sock = ioClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { token, roomId },
    });
    openSockets.push(sock);
    return sock;
  }

  beforeAll(async () => {
    config = loadAppConfig({
      ...process.env,
      SESSION_JWT_SECRET:
        process.env["SESSION_JWT_SECRET"] && process.env["SESSION_JWT_SECRET"].length >= 32
          ? process.env["SESSION_JWT_SECRET"]
          : "t111-session-jwt-secret-key-0123456789abcdef0123456789",
      INVITE_HMAC_SECRET:
        process.env["INVITE_HMAC_SECRET"] && process.env["INVITE_HMAC_SECRET"].length >= 32
          ? process.env["INVITE_HMAC_SECRET"]
          : "t111-invite-hmac-secret-key-0123456789abcdef0123456789",
      CORS_ORIGIN: "http://localhost:3000",
      PUBLIC_WEB_URL: "http://localhost:3000",
    });

    const app = createApp({
      corsOrigin: config.env.corsOrigin,
      config,
      getPrisma: getPrismaClient,
      getPurgeNotifier: () => gateway,
    });
    server = http.createServer(app);
    gateway = attachRealtimeGateway(server, {
      config,
      getPrisma: getPrismaClient,
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    for (const sock of openSockets.splice(0)) {
      if (sock.connected) sock.disconnect();
      else sock.close();
    }
    const prisma = getPrismaClient();
    for (const roomId of createdRoomIds.splice(0)) {
      await prisma.tripRoom.deleteMany({ where: { id: roomId } });
    }
  });

  afterAll(async () => {
    await gateway.close();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await closeDatabaseClient();
  });

  it("supports GUIDE_ME creation, GUIDE_JOIN role derivation, persist-before-ack, idempotent dedupe, >40 char validation, and concurrent max-3 cap", async () => {
    const prisma = getPrismaClient();

    // 0. SAFE_TRIP remains strictly disabled (403 MODE_NOT_AVAILABLE).
    const safeTripRes = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "SAFE_TRIP",
        title: "Blocked Safe Trip",
        creatorDisplayName: "Blocked",
      }),
    });
    expect(safeTripRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await safeTripRes.json()).error.code).toBe(
      "MODE_NOT_AVAILABLE"
    );

    // 1. Create GUIDE_ME room.
    const createRes = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "GUIDE_ME",
        title: "T1.11 Guide Me Lahore",
        creatorDisplayName: "Driver Creator",
        ttlHours: 2,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = CreateTripResponseSchema.parse(await createRes.json());
    createdRoomIds.push(created.roomId);
    expect(created.snapshot.mode).toBe("GUIDE_ME");
    expect(created.shortCode).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);

    // 2. Creator mints a GUIDE_JOIN invite (private #t= fragment, shortCode: null).
    const guideInviteRes = await fetch(
      `${baseUrl}/api/v1/trips/${created.roomId}/invitations`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${created.sessionToken}`,
        },
        body: JSON.stringify({ purpose: "GUIDE_JOIN", rotate: false }),
      }
    );
    expect(guideInviteRes.status).toBe(201);
    const guideInvite = CreateInviteResponseSchema.parse(await guideInviteRes.json());
    expect(guideInvite.shortCode).toBeNull();
    expect(guideInvite.inviteUrl).toContain("/join#t=");

    // 3. Guide joins via GUIDE_JOIN token -> server derives GUIDE role regardless of requestedRole.
    const guideJoinRes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: extractInviteTokenFromUrl(guideInvite.inviteUrl),
        displayName: "Remote Co-Pilot",
        requestedRole: "VIEWER",
      }),
    });
    expect(guideJoinRes.status).toBe(200);
    const guideJoined = JoinTripResponseSchema.parse(await guideJoinRes.json());
    const guideMember = guideJoined.snapshot.participants.find(
      (p) => p.id === guideJoined.participantId
    );
    expect(guideMember?.role).toBe("GUIDE");

    // 4. Traveler joins via general invite token -> cannot create guide pins.
    const travelerJoinRes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: extractInviteTokenFromUrl(created.inviteUrl!),
        displayName: "Passenger Car",
        requestedRole: "TRAVELER",
      }),
    });
    expect(travelerJoinRes.status).toBe(200);
    const travelerJoined = JoinTripResponseSchema.parse(await travelerJoinRes.json());

    // 5. Connect Creator, Guide, and Traveler sockets and wait for initial trip:state.
    const creatorSock = connectSocket(created.sessionToken, created.roomId);
    const guideSock = connectSocket(guideJoined.sessionToken, created.roomId);
    const travelerSock = connectSocket(travelerJoined.sessionToken, created.roomId);
    await Promise.all([
      waitForEvent(creatorSock, ServerToClientEvents.TRIP_STATE),
      waitForEvent(guideSock, ServerToClientEvents.TRIP_STATE),
      waitForEvent(travelerSock, ServerToClientEvents.TRIP_STATE),
    ]);

    // 6. GUIDE role is strictly non-sharing on GPS (location:update -> FORBIDDEN).
    const gpsErrPromise = waitForEvent<{ code: string }>(guideSock, ServerToClientEvents.ERROR);
    guideSock.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.5204,
      lng: 74.3587,
      accuracyM: 12,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    expect((await gpsErrPromise).code).toBe("FORBIDDEN");

    // 7. TRAVELER cannot drop Guide pins (FORBIDDEN).
    const travelerAck = await emitGuidePinCreate(travelerSock, {
      idempotencyKey: crypto.randomUUID(),
      label: "Unauthorized pin",
      lat: 31.5204,
      lng: 74.3587,
    });
    expect(travelerAck).toEqual({ ok: false, error: "FORBIDDEN" });

    // 8. > 40 character label is rejected (VALIDATION_ERROR).
    const longLabelAck = await emitGuidePinCreate(guideSock, {
      idempotencyKey: crypto.randomUUID(),
      label: "A".repeat(41),
      lat: 31.5204,
      lng: 74.3587,
    });
    expect(longLabelAck).toEqual({ ok: false, error: "VALIDATION_ERROR" });

    // 9. Persist-before-ack + broadcast + 30-min TTL + idempotent retry deduplication.
    const pin1Key = crypto.randomUUID();
    const creatorPinEventPromise = waitForEvent<unknown>(
      creatorSock,
      ServerToClientEvents.GUIDEPIN_CREATED
    );
    const pin1Ack = await emitGuidePinCreate(guideSock, {
      idempotencyKey: pin1Key,
      label: "Turn left at canal bridge",
      lat: 31.521,
      lng: 74.359,
    });
    expect(pin1Ack.ok).toBe(true);
    expect(pin1Ack.pinId).toBeTruthy();

    const broadcastPin1 = GuidePinCreatedEventSchema.parse(await creatorPinEventPromise);
    expect(broadcastPin1.pin.id).toBe(pin1Ack.pinId);
    expect(broadcastPin1.pin.label).toBe("Turn left at canal bridge");
    const ttlMin =
      (Date.parse(broadcastPin1.pin.expiresAt) - Date.parse(broadcastPin1.pin.createdAt)) / 60_000;
    expect(ttlMin).toBeGreaterThanOrEqual(29.5);
    expect(ttlMin).toBeLessThanOrEqual(30.5);

    // Retry with identical idempotencyKey returns same pinId, creates 0 duplicate rows, and does not re-broadcast.
    let extraBroadcasts = 0;
    creatorSock.on(ServerToClientEvents.GUIDEPIN_CREATED, () => {
      extraBroadcasts += 1;
    });
    const pin1DupAck = await emitGuidePinCreate(guideSock, {
      idempotencyKey: pin1Key,
      label: "Turn left at canal bridge",
      lat: 31.521,
      lng: 74.359,
    });
    expect(pin1DupAck).toEqual({ ok: true, pinId: pin1Ack.pinId });
    await new Promise((r) => setTimeout(r, 150));
    expect(extraBroadcasts).toBe(0);
    expect(await prisma.guideWaypoint.count({ where: { roomId: created.roomId } })).toBe(1);

    // 10. Drop pin #2 normally, then fire 3 concurrent creates -> ONLY 1 may succeed (max 3 cap under FOR UPDATE).
    const pin2Ack = await emitGuidePinCreate(guideSock, {
      idempotencyKey: crypto.randomUUID(),
      label: "Keep right near flyover",
      lat: 31.525,
      lng: 74.361,
    });
    expect(pin2Ack.ok).toBe(true);

    const concurrentAcks = await Promise.all([
      emitGuidePinCreate(guideSock, {
        idempotencyKey: crypto.randomUUID(),
        label: "Race Pin A",
        lat: 31.527,
        lng: 74.362,
      }),
      emitGuidePinCreate(guideSock, {
        idempotencyKey: crypto.randomUUID(),
        label: "Race Pin B",
        lat: 31.528,
        lng: 74.363,
      }),
      emitGuidePinCreate(guideSock, {
        idempotencyKey: crypto.randomUUID(),
        label: "Race Pin C",
        lat: 31.529,
        lng: 74.364,
      }),
    ]);

    const okCount = concurrentAcks.filter((a) => a.ok).length;
    const limitCount = concurrentAcks.filter((a) => !a.ok && a.error === "PIN_LIMIT_REACHED").length;
    expect(okCount).toBe(1);
    expect(limitCount).toBe(2);

    const dbActivePins = await prisma.guideWaypoint.count({
      where: { roomId: created.roomId, active: true },
    });
    expect(dbActivePins).toBe(3);

    // 11. CONVOY rooms reject guidepin:create (FORBIDDEN).
    const convoyRes = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "CONVOY",
        title: "Convoy No Pins",
        creatorDisplayName: "Convoy Lead",
      }),
    });
    const convoy = CreateTripResponseSchema.parse(await convoyRes.json());
    createdRoomIds.push(convoy.roomId);
    const convoySock = connectSocket(convoy.sessionToken, convoy.roomId);
    await waitForEvent(convoySock, ServerToClientEvents.TRIP_STATE);

    const convoyPinAck = await emitGuidePinCreate(convoySock, {
      idempotencyKey: crypto.randomUUID(),
      label: "Should Fail",
      lat: 31.52,
      lng: 74.35,
    });
    expect(convoyPinAck).toEqual({ ok: false, error: "FORBIDDEN" });
  });

  it("hydrates active pins on trip:state/resync, enforces guidepin:expire authorization & cross-room isolation, and purges guide_waypoints on Kill Room", async () => {
    const prisma = getPrismaClient();

    // Create two GUIDE_ME rooms for cross-room pinId isolation testing.
    const [resA, resB] = await Promise.all([
      fetch(`${baseUrl}/api/v1/trips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "GUIDE_ME",
          title: "Guide Room A",
          creatorDisplayName: "Creator A",
        }),
      }),
      fetch(`${baseUrl}/api/v1/trips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "GUIDE_ME",
          title: "Guide Room B",
          creatorDisplayName: "Creator B",
        }),
      }),
    ]);
    const roomA = CreateTripResponseSchema.parse(await resA.json());
    const roomB = CreateTripResponseSchema.parse(await resB.json());
    createdRoomIds.push(roomA.roomId, roomB.roomId);

    // Join a Traveler into Room A.
    const travRes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: extractInviteTokenFromUrl(roomA.inviteUrl!),
        displayName: "Traveler A",
        requestedRole: "TRAVELER",
      }),
    });
    const travA = JoinTripResponseSchema.parse(await travRes.json());

    const sockA = connectSocket(roomA.sessionToken, roomA.roomId);
    const sockB = connectSocket(roomB.sessionToken, roomB.roomId);
    const travSockA = connectSocket(travA.sessionToken, roomA.roomId);
    await Promise.all([
      waitForEvent(sockA, ServerToClientEvents.TRIP_STATE),
      waitForEvent(sockB, ServerToClientEvents.TRIP_STATE),
      waitForEvent(travSockA, ServerToClientEvents.TRIP_STATE),
    ]);

    // Creator A drops 2 pins; backdate 1 pin's expiresAt so it is expired.
    const activePinAck = await emitGuidePinCreate(sockA, {
      idempotencyKey: crypto.randomUUID(),
      label: "Active Turn Pin",
      lat: 31.52,
      lng: 74.35,
    });
    const expiredPinAck = await emitGuidePinCreate(sockA, {
      idempotencyKey: crypto.randomUUID(),
      label: "Old Expired Pin",
      lat: 31.53,
      lng: 74.36,
    });
    expect(activePinAck.ok && expiredPinAck.ok).toBe(true);

    await prisma.guideWaypoint.update({
      where: { id: expiredPinAck.pinId! },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    // GET /state and trip:resync must include ONLY the active unexpired pin.
    const stateRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/state`, {
      headers: { Authorization: `Bearer ${roomA.sessionToken}` },
    });
    const snap = TripSnapshotSchema.parse(await stateRes.json());
    expect(snap.activeGuidePins.map((p) => p.id)).toEqual([activePinAck.pinId]);

    const resyncPromise = waitForEvent<unknown>(travSockA, ServerToClientEvents.TRIP_STATE);
    travSockA.emit(ClientToServerEvents.TRIP_RESYNC, {});
    const resynced = TripStateEventSchema.parse(await resyncPromise);
    expect(resynced.snapshot.activeGuidePins.map((p) => p.id)).toEqual([activePinAck.pinId]);

    // Unauthorized Traveler A cannot expire Room A's pin (FORBIDDEN).
    const travErrP = waitForEvent<{ code: string }>(travSockA, ServerToClientEvents.ERROR);
    travSockA.emit(ClientToServerEvents.GUIDEPIN_EXPIRE, { pinId: activePinAck.pinId! });
    expect((await travErrP).code).toBe("FORBIDDEN");

    // Cross-room Creator B cannot expire Room A's pin (FORBIDDEN).
    const crossErrP = waitForEvent<{ code: string }>(sockB, ServerToClientEvents.ERROR);
    sockB.emit(ClientToServerEvents.GUIDEPIN_EXPIRE, { pinId: activePinAck.pinId! });
    expect((await crossErrP).code).toBe("FORBIDDEN");

    // Authorized Creator A expires the active pin -> broadcast guidepin:expired.
    const expiredBroadcastP = waitForEvent<unknown>(
      travSockA,
      ServerToClientEvents.GUIDEPIN_EXPIRED
    );
    sockA.emit(ClientToServerEvents.GUIDEPIN_EXPIRE, { pinId: activePinAck.pinId! });
    const expiredBroadcast = GuidePinExpiredEventSchema.parse(await expiredBroadcastP);
    expect(expiredBroadcast.pinId).toBe(activePinAck.pinId);

    // Drop one more pin so guide_waypoints is non-empty, then purgeRoom(KILL) -> 0 rows remain.
    const pinBeforeKill = await emitGuidePinCreate(sockA, {
      idempotencyKey: crypto.randomUUID(),
      label: "Before Kill Pin",
      lat: 31.54,
      lng: 74.37,
    });
    expect(pinBeforeKill.ok).toBe(true);
    expect(await prisma.guideWaypoint.count({ where: { roomId: roomA.roomId } })).toBeGreaterThan(0);

    await purgeRoom({
      getPrisma: getPrismaClient,
      roomId: roomA.roomId,
      reason: "KILLED",
      actorId: roomA.participantId,
      notifier: gateway,
    });

    expect(await prisma.guideWaypoint.count({ where: { roomId: roomA.roomId } })).toBe(0);

    // Direct service call after kill is rejected with TRIP_ENDED.
    const postKillCreate = await gateway.guidePinService.createGuidePin(
      { participantId: roomA.participantId, roomId: roomA.roomId, role: "CREATOR" },
      {
        idempotencyKey: crypto.randomUUID(),
        label: "After Kill",
        lat: 31.55,
        lng: 74.38,
      }
    );
    expect(postKillCreate.ok).toBe(false);
    if (!postKillCreate.ok) {
      expect(postKillCreate.code).toBe("TRIP_ENDED");
    }
  });
});
