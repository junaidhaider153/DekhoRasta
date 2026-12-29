import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CreateInviteResponseSchema,
  CreateTripResponseSchema,
  ErrorEnvelopeSchema,
  HttpLocationStopResponseSchema,
  HttpLocationUpdateResponseSchema,
  JoinTripResponseSchema,
  LocationClearedEventSchema,
  SafetyAlertEventSchema,
  ServerToClientEvents,
  TripLocationEventSchema,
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

function extractInviteToken(inviteUrl: string): string {
  const parsed = new URL(inviteUrl);
  const params = new URLSearchParams(parsed.hash.slice(1));
  const token = params.get("t");
  if (!token) throw new Error("Missing #t= token in inviteUrl");
  return token;
}

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 10_000): Promise<T> {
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

describe("Headless HTTP location ingest POST/DELETE /api/v1/trips/:id/location (T2.2)", () => {
  let safeTripConfig: AppConfig;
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
    const testEnv = {
      ...process.env,
      SESSION_JWT_SECRET:
        process.env["SESSION_JWT_SECRET"] && process.env["SESSION_JWT_SECRET"].length >= 32
          ? process.env["SESSION_JWT_SECRET"]
          : "t22-session-jwt-secret-key-0123456789abcdef0123456789",
      INVITE_HMAC_SECRET:
        process.env["INVITE_HMAC_SECRET"] && process.env["INVITE_HMAC_SECRET"].length >= 32
          ? process.env["INVITE_HMAC_SECRET"]
          : "t22-invite-hmac-secret-key-0123456789abcdef0123456789",
      CORS_ORIGIN: "http://localhost:3000",
      PUBLIC_WEB_URL: "http://localhost:3000",
    };

    const shippedConfig = loadAppConfig(testEnv);
    safeTripConfig = {
      ...shippedConfig,
      tripPolicy: {
        ...shippedConfig.tripPolicy,
        room: {
          ...shippedConfig.tripPolicy.room,
          enabled_modes: ["CONVOY", "GUIDE_ME", "SAFE_TRIP"],
        },
      },
    };

    const app = createApp({
      corsOrigin: safeTripConfig.env.corsOrigin,
      config: safeTripConfig,
      getPrisma: getPrismaClient,
      getPurgeNotifier: () => gateway,
      rateLimits: { enabled: false },
    });
    server = http.createServer(app);
    gateway = attachRealtimeGateway(server, {
      config: safeTripConfig,
      getPrisma: getPrismaClient,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const sock of openSockets.splice(0)) {
      if (sock.connected) sock.disconnect();
      else sock.close();
    }
    const prisma = getPrismaClient();
    for (const roomId of createdRoomIds.splice(0)) {
      gateway.guardianAnomalyService.clearRoomMemory(roomId);
      await prisma.tripRoom.deleteMany({ where: { id: roomId } });
    }
  });

  afterAll(async () => {
    await gateway.close();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await closeDatabaseClient();
  });

  it("persists PostGIS geom + battery_pct, fans out trip:location & location-cleared over Socket.IO, and triggers SAFE_TRIP LOW_BATTERY alert", async () => {
    const prisma = getPrismaClient();

    // 1. Create SAFE_TRIP room + Guardian + a separate CONVOY room for cross-room & VIEWER checks.
    const safeRes = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "SAFE_TRIP",
        title: "T2.2 Native Background Test",
        creatorDisplayName: "Amina",
      }),
    });
    expect(safeRes.status).toBe(201);
    const safeTrip = CreateTripResponseSchema.parse(await safeRes.json());
    createdRoomIds.push(safeTrip.roomId);

    const invRes = await fetch(`${baseUrl}/api/v1/trips/${safeTrip.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${safeTrip.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "SAFE_TRIP_GUARDIAN", label: "Abbu" }),
    });
    expect(invRes.status).toBe(201);
    const inv = CreateInviteResponseSchema.parse(await invRes.json());

    const gJoinRes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: extractInviteToken(inv.inviteUrl),
        displayName: "Abbu",
      }),
    });
    expect(gJoinRes.status).toBe(200);
    const guardian = JoinTripResponseSchema.parse(await gJoinRes.json());

    const convoyRes = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "CONVOY",
        title: "Other Room",
        creatorDisplayName: "Other Lead",
      }),
    });
    expect(convoyRes.status).toBe(201);
    const convoy = CreateTripResponseSchema.parse(await convoyRes.json());
    createdRoomIds.push(convoy.roomId);

    const viewerJoinRes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shortCode: convoy.shortCode!,
        displayName: "Spectator",
        requestedRole: "VIEWER",
      }),
    });
    expect(viewerJoinRes.status).toBe(200);
    const viewer = JoinTripResponseSchema.parse(await viewerJoinRes.json());

    const samplePayload = {
      lat: 31.520412,
      lng: 74.358741,
      accuracyM: 14,
      speedMps: 12.5,
      headingDeg: 90,
      batteryPct: 9,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    };

    // Unauthenticated -> 401.
    const unauthRes = await fetch(`${baseUrl}/api/v1/trips/${safeTrip.roomId}/location`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(samplePayload),
    });
    expect(unauthRes.status).toBe(401);

    // Cross-room -> 403.
    const crossRes = await fetch(`${baseUrl}/api/v1/trips/${safeTrip.roomId}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${convoy.sessionToken}`,
      },
      body: JSON.stringify(samplePayload),
    });
    expect(crossRes.status).toBe(403);

    // GUARDIAN -> 403.
    const guardianPost = await fetch(`${baseUrl}/api/v1/trips/${safeTrip.roomId}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guardian.sessionToken}`,
      },
      body: JSON.stringify(samplePayload),
    });
    expect(guardianPost.status).toBe(403);

    // VIEWER -> 403.
    const viewerPost = await fetch(`${baseUrl}/api/v1/trips/${convoy.roomId}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${viewer.sessionToken}`,
      },
      body: JSON.stringify(samplePayload),
    });
    expect(viewerPost.status).toBe(403);

    // Connect Guardian socket to observe realtime fan-out from headless HTTP ingest!
    const guardianSock = connectSocket(guardian.sessionToken, safeTrip.roomId);
    await waitForEvent(guardianSock, ServerToClientEvents.TRIP_STATE);

    const locPromise = waitForEvent<unknown>(guardianSock, ServerToClientEvents.TRIP_LOCATION);
    const alertPromise = waitForEvent<unknown>(guardianSock, ServerToClientEvents.SAFETY_ALERT);

    const okPost = await fetch(`${baseUrl}/api/v1/trips/${safeTrip.roomId}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${safeTrip.sessionToken}`,
      },
      body: JSON.stringify(samplePayload),
    });
    expect(okPost.status).toBe(200);
    const parsedPost = HttpLocationUpdateResponseSchema.parse(await okPost.json());
    expect(parsedPost.location.batteryPct).toBe(9);
    expect(parsedPost.location.sequence).toBe(1);

    // Verify PostGIS geom + battery_pct persisted in live_locations.
    const dbRows = await prisma.$queryRaw<Array<{ has_geom: boolean; battery_pct: number | null }>>`
      SELECT (geom IS NOT NULL) AS has_geom, battery_pct
      FROM live_locations
      WHERE participant_id = ${safeTrip.participantId}::uuid
    `;
    expect(dbRows[0]).toEqual({ has_geom: true, battery_pct: 9 });

    // Verify Guardian received BOTH trip:location AND LOW_BATTERY safety:alert over Socket.IO.
    const locEvt = TripLocationEventSchema.parse(await locPromise);
    expect(locEvt.location.participantId).toBe(safeTrip.participantId);
    expect(locEvt.location.batteryPct).toBe(9);

    const alertEvt = SafetyAlertEventSchema.parse(await alertPromise);
    expect(alertEvt.alert.alertType).toBe("LOW_BATTERY");
    expect(alertEvt.alert.status).toBe("OPEN");

    // DELETE /trips/:id/location clears live_locations and broadcasts trip:location-cleared.
    const clearedPromise = waitForEvent<unknown>(
      guardianSock,
      ServerToClientEvents.LOCATION_CLEARED
    );
    const delRes = await fetch(`${baseUrl}/api/v1/trips/${safeTrip.roomId}/location`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${safeTrip.sessionToken}` },
    });
    expect(delRes.status).toBe(200);
    const parsedDel = HttpLocationStopResponseSchema.parse(await delRes.json());
    expect(parsedDel.cleared).toBe(true);

    const clearedEvt = LocationClearedEventSchema.parse(await clearedPromise);
    expect(clearedEvt.participantId).toBe(safeTrip.participantId);
    expect(
      await prisma.liveLocation.count({ where: { participantId: safeTrip.participantId } })
    ).toBe(0);
  });

  it("enforces per-participant sliding-window rate limits (429) and rejects HTTP writes after purgeRoom('KILLED')", async () => {
    const res = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "CONVOY",
        title: "T2.2 Rate & Kill Check",
        creatorDisplayName: "Driver",
      }),
    });
    expect(res.status).toBe(201);
    const trip = CreateTripResponseSchema.parse(await res.json());
    createdRoomIds.push(trip.roomId);

    const maxPer10s =
      safeTripConfig.tripPolicy.rate_limits.location_update_max_per_participant_per_10s;

    // Send maxPer10s valid updates, then expect the next one to hit 429 RATE_LIMITED.
    for (let seq = 1; seq <= maxPer10s; seq += 1) {
      const r = await fetch(`${baseUrl}/api/v1/trips/${trip.roomId}/location`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${trip.sessionToken}`,
        },
        body: JSON.stringify({
          lat: 31.52 + seq * 0.0002,
          lng: 74.35,
          accuracyM: 12,
          capturedAt: new Date().toISOString(),
          sequence: seq,
        }),
      });
      expect(r.status).toBe(200);
    }

    const rateRes = await fetch(`${baseUrl}/api/v1/trips/${trip.roomId}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${trip.sessionToken}`,
      },
      body: JSON.stringify({
        lat: 31.525,
        lng: 74.35,
        accuracyM: 12,
        capturedAt: new Date().toISOString(),
        sequence: maxPer10s + 1,
      }),
    });
    expect(rateRes.status).toBe(429);
    expect(ErrorEnvelopeSchema.parse(await rateRes.json()).error.code).toBe("RATE_LIMITED");

    // Kill the room and verify subsequent HTTP location POST is rejected (410 TRIP_ENDED).
    await purgeRoom({
      getPrisma: getPrismaClient,
      roomId: trip.roomId,
      reason: "KILLED",
      actorId: trip.participantId,
      notifier: gateway,
    });

    const postKillRes = await fetch(`${baseUrl}/api/v1/trips/${trip.roomId}/location`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${trip.sessionToken}`,
      },
      body: JSON.stringify({
        lat: 31.526,
        lng: 74.35,
        accuracyM: 12,
        capturedAt: new Date().toISOString(),
        sequence: maxPer10s + 2,
      }),
    });
    expect(postKillRes.status).toBe(410);
    expect(ErrorEnvelopeSchema.parse(await postKillRes.json()).error.code).toBe("TRIP_ENDED");
  });
});
