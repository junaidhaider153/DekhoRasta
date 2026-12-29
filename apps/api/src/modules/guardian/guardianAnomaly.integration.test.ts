import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AcknowledgeSafetyAlertResponseSchema,
  CreateInviteResponseSchema,
  CreateTripResponseSchema,
  ErrorEnvelopeSchema,
  JoinTripResponseSchema,
  SafetyAlertEventSchema,
  ServerToClientEvents,
  SetTripRouteResponseSchema,
  TripSnapshotSchema,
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

describe("PostGIS SAFE_TRIP Guardian Anomaly Evaluator & Route Endpoint (T2.4)", () => {
  let shippedConfig: AppConfig;
  let safeTripConfig: AppConfig;
  let shippedServer: http.Server;
  let shippedBaseUrl: string;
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

  async function createSafeTripWithGuardian(destination?: {
    label: string;
    lat: number;
    lng: number;
  }) {
    const createRes = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "SAFE_TRIP",
        title: "T2.4 Safe Trip Test",
        creatorDisplayName: "Traveler",
        ...(destination ? { destination } : {}),
      }),
    });
    expect(createRes.status).toBe(201);
    const created = CreateTripResponseSchema.parse(await createRes.json());
    createdRoomIds.push(created.roomId);

    const invRes = await fetch(`${baseUrl}/api/v1/trips/${created.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${created.sessionToken}`,
      },
      body: JSON.stringify({
        purpose: "SAFE_TRIP_GUARDIAN",
        label: "Guardian One",
      }),
    });
    expect(invRes.status).toBe(201);
    const invite = CreateInviteResponseSchema.parse(await invRes.json());

    const joinRes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: extractInviteToken(invite.inviteUrl),
        displayName: "Guardian One",
      }),
    });
    expect(joinRes.status).toBe(200);
    const guardian = JoinTripResponseSchema.parse(await joinRes.json());

    return { created, guardian };
  }

  beforeAll(async () => {
    const testEnv = {
      ...process.env,
      SESSION_JWT_SECRET:
        process.env["SESSION_JWT_SECRET"] && process.env["SESSION_JWT_SECRET"].length >= 32
          ? process.env["SESSION_JWT_SECRET"]
          : "t24-session-jwt-secret-key-0123456789abcdef0123456789",
      INVITE_HMAC_SECRET:
        process.env["INVITE_HMAC_SECRET"] && process.env["INVITE_HMAC_SECRET"].length >= 32
          ? process.env["INVITE_HMAC_SECRET"]
          : "t24-invite-hmac-secret-key-0123456789abcdef0123456789",
      CORS_ORIGIN: "http://localhost:3000",
      PUBLIC_WEB_URL: "http://localhost:3000",
    };

    shippedConfig = loadAppConfig(testEnv);
    const shippedApp = createApp({
      corsOrigin: shippedConfig.env.corsOrigin,
      config: shippedConfig,
      getPrisma: getPrismaClient,
      rateLimits: { enabled: false },
    });
    shippedServer = http.createServer(shippedApp);
    await new Promise<void>((resolve) => shippedServer.listen(0, "127.0.0.1", () => resolve()));
    shippedBaseUrl = `http://127.0.0.1:${(shippedServer.address() as AddressInfo).port}`;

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
    if (shippedServer.listening) {
      await new Promise<void>((resolve) => shippedServer.close(() => resolve()));
    }
    await closeDatabaseClient();
  });

  it("keeps SAFE_TRIP disabled (403 MODE_NOT_AVAILABLE) under shipped configs/trip_policy.yaml", async () => {
    const res = await fetch(`${shippedBaseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "SAFE_TRIP",
        title: "Blocked Until T2.6",
        creatorDisplayName: "Traveler",
      }),
    });
    expect(res.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("MODE_NOT_AVAILABLE");
  });

  it("enforces PUT /trips/:id/route authorization (CREATOR SAFE_TRIP only) and geometry validation", async () => {
    const prisma = getPrismaClient();
    const { created, guardian } = await createSafeTripWithGuardian();

    const convoyRes = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "CONVOY",
        title: "Convoy No Route",
        creatorDisplayName: "Lead",
      }),
    });
    expect(convoyRes.status).toBe(201);
    const convoy = CreateTripResponseSchema.parse(await convoyRes.json());
    createdRoomIds.push(convoy.roomId);

    const validRoute = {
      routeGeojson: {
        type: "LineString",
        coordinates: [
          [74.3, 31.5],
          [74.4, 31.5],
        ],
      },
    };

    // CREATOR on SAFE_TRIP succeeds.
    const okRes = await fetch(`${baseUrl}/api/v1/trips/${created.roomId}/route`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${created.sessionToken}`,
      },
      body: JSON.stringify(validRoute),
    });
    expect(okRes.status).toBe(200);
    const parsedOk = SetTripRouteResponseSchema.parse(await okRes.json());
    expect(parsedOk.vertexCount).toBe(2);

    // Audit log records vertexCount without raw coordinates.
    const audit = await prisma.roomAuditEvent.findFirst({
      where: { roomId: created.roomId, action: "ROUTE_UPDATED" },
    });
    expect(audit).not.toBeNull();
    expect(JSON.stringify(audit?.metadataRedacted)).not.toContain("74.3");
    expect(JSON.stringify(audit?.metadataRedacted)).not.toContain("31.5");

    // GUARDIAN cannot set route -> 403.
    const guardianRes = await fetch(`${baseUrl}/api/v1/trips/${created.roomId}/route`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guardian.sessionToken}`,
      },
      body: JSON.stringify(validRoute),
    });
    expect(guardianRes.status).toBe(403);

    // Cross-room token -> 403.
    const crossRes = await fetch(`${baseUrl}/api/v1/trips/${created.roomId}/route`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${convoy.sessionToken}`,
      },
      body: JSON.stringify(validRoute),
    });
    expect(crossRes.status).toBe(403);

    // CONVOY creator -> 403.
    const convoyRouteRes = await fetch(`${baseUrl}/api/v1/trips/${convoy.roomId}/route`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${convoy.sessionToken}`,
      },
      body: JSON.stringify(validRoute),
    });
    expect(convoyRouteRes.status).toBe(403);

    // Invalid geometry (< 2 vertices) -> 400.
    const badRes = await fetch(`${baseUrl}/api/v1/trips/${created.roomId}/route`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${created.sessionToken}`,
      },
      body: JSON.stringify({
        routeGeojson: { type: "LineString", coordinates: [[74.3, 31.5]] },
      }),
    });
    expect(badRes.status).toBe(400);

    // Clearing route with null -> 200 vertexCount 0.
    const clearRes = await fetch(`${baseUrl}/api/v1/trips/${created.roomId}/route`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${created.sessionToken}`,
      },
      body: JSON.stringify({ routeGeojson: null }),
    });
    expect(clearRes.status).toBe(200);
    expect(SetTripRouteResponseSchema.parse(await clearRes.json()).vertexCount).toBe(0);
  });

  it("evaluates OFF_ROUTE via PostGIS ST_Distance with noisy-fix suppression, sustained breach, dedupe, broadcast, and recovery", async () => {
    const prisma = getPrismaClient();
    const { created, guardian } = await createSafeTripWithGuardian();

    // Set east-west route corridor along lat 31.5000.
    const routeRes = await fetch(`${baseUrl}/api/v1/trips/${created.roomId}/route`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${created.sessionToken}`,
      },
      body: JSON.stringify({
        routeGeojson: {
          type: "LineString",
          coordinates: [
            [74.3, 31.5],
            [74.4, 31.5],
          ],
        },
      }),
    });
    expect(routeRes.status).toBe(200);

    const guardianSocket = connectSocket(guardian.sessionToken, created.roomId);
    await waitForEvent(guardianSocket, ServerToClientEvents.TRIP_STATE);

    const actor = {
      participantId: created.participantId,
      roomId: created.roomId,
      role: "CREATOR" as const,
    };
    const baseMs = Date.now();

    // 1. Inside corridor (~55m north of line): 0 alerts.
    const loc1 = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.5005,
      lng: 74.35,
      accuracyM: 12,
      capturedAt: new Date(baseMs).toISOString(),
      sequence: 1,
    });
    expect(loc1.ok).toBe(true);
    if (!loc1.ok) throw new Error("Expected ok");

    const r1 = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: loc1.location,
      rawAccuracyM: loc1.rawAccuracyM,
      heartbeatOnly: loc1.heartbeatOnly,
      nowMs: baseMs,
    });
    expect(r1).toHaveLength(0);

    // 2. Noisy > 80m fix far off-route: ignored, 0 alerts.
    const locNoisy = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.515,
      lng: 74.35,
      accuracyM: 120,
      capturedAt: new Date(baseMs + 1000).toISOString(),
      sequence: 2,
    });
    expect(locNoisy.ok).toBe(true);
    if (!locNoisy.ok) throw new Error("Expected ok");

    const rNoisy = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: locNoisy.location,
      rawAccuracyM: locNoisy.rawAccuracyM,
      heartbeatOnly: locNoisy.heartbeatOnly,
      nowMs: baseMs + 1000,
    });
    expect(rNoisy).toHaveLength(0);

    // 3. Accurate fix ~1.1 km north of corridor at t0: starts breach timer (pending, 0 alerts).
    const locOff1 = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.51,
      lng: 74.35,
      accuracyM: 15,
      capturedAt: new Date(baseMs + 2000).toISOString(),
      sequence: 3,
    });
    expect(locOff1.ok).toBe(true);
    if (!locOff1.ok) throw new Error("Expected ok");

    const tOffStart = baseMs + 2000;
    const rOffStart = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: { ...locOff1.location, capturedAt: new Date(tOffStart).toISOString() },
      rawAccuracyM: 15,
      heartbeatOnly: false,
      nowMs: tOffStart,
    });
    expect(rOffStart).toHaveLength(0);

    // 4. Sustained off-route at t0 + 50s (>= 45s): creates 1 OFF_ROUTE alert + broadcasts to guardian.
    const alertPromise = waitForEvent<unknown>(guardianSocket, ServerToClientEvents.SAFETY_ALERT);
    const tOffSustained = tOffStart + 50_000;
    const rOffSustained = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: { ...locOff1.location, capturedAt: new Date(tOffSustained).toISOString() },
      rawAccuracyM: 15,
      heartbeatOnly: false,
      nowMs: tOffSustained,
    });
    expect(rOffSustained).toHaveLength(1);
    expect(rOffSustained[0]?.alert.alertType).toBe("OFF_ROUTE");
    expect(rOffSustained[0]?.alert.status).toBe("OPEN");
    expect(rOffSustained[0]?.alert.advisoryMessage.toLowerCase()).toContain("check in");

    const receivedEvt = SafetyAlertEventSchema.parse(await alertPromise);
    expect(receivedEvt.alert.alertType).toBe("OFF_ROUTE");
    expect(receivedEvt.alert.status).toBe("OPEN");

    // 5. Repeat off-route fix at t0 + 65s: deduplicated (0 new emissions, still 1 DB row).
    const rRepeat = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: { ...locOff1.location, capturedAt: new Date(tOffStart + 65_000).toISOString() },
      rawAccuracyM: 15,
      heartbeatOnly: false,
      nowMs: tOffStart + 65_000,
    });
    expect(rRepeat).toHaveLength(0);
    expect(
      await prisma.safetyAlert.count({ where: { roomId: created.roomId, alertType: "OFF_ROUTE" } })
    ).toBe(1);

    // 6. Return inside corridor -> resolves OPEN OFF_ROUTE alert and broadcasts RESOLVED.
    const locBack = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.5003,
      lng: 74.36,
      accuracyM: 12,
      capturedAt: new Date(baseMs + 3000).toISOString(),
      sequence: 4,
    });
    expect(locBack.ok).toBe(true);
    if (!locBack.ok) throw new Error("Expected ok");

    const resolvedPromise = waitForEvent<unknown>(guardianSocket, ServerToClientEvents.SAFETY_ALERT);
    const tRecovered = tOffStart + 75_000;
    const rRecovered = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: { ...locBack.location, capturedAt: new Date(tRecovered).toISOString() },
      rawAccuracyM: 12,
      heartbeatOnly: false,
      nowMs: tRecovered,
    });
    expect(rRecovered).toHaveLength(1);
    expect(rRecovered[0]?.alert.status).toBe("RESOLVED");

    const resolvedEvt = SafetyAlertEventSchema.parse(await resolvedPromise);
    expect(resolvedEvt.alert.status).toBe("RESOLVED");
  });

  it("evaluates UNPLANNED_STOP with near-destination suppression, CHAI/FUEL flare suppression, trigger, and movement recovery", async () => {
    const prisma = getPrismaClient();
    const { created } = await createSafeTripWithGuardian({
      label: "Destination",
      lat: 31.6,
      lng: 74.35,
    });

    const actor = {
      participantId: created.participantId,
      roomId: created.roomId,
      role: "CREATOR" as const,
    };
    const t0 = Date.now();

    // 1. Stationary near destination (<= 300m) for > 5 min -> suppressed.
    const nearFix = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.6005, // ~55m from destination
      lng: 74.35,
      accuracyM: 12,
      capturedAt: new Date(t0).toISOString(),
      sequence: 1,
    });
    expect(nearFix.ok).toBe(true);
    if (!nearFix.ok) throw new Error("Expected ok");

    await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: nearFix.location,
      rawAccuracyM: 12,
      heartbeatOnly: false,
      nowMs: t0,
    });
    const nearStopRes = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: nearFix.location,
      rawAccuracyM: 12,
      heartbeatOnly: true,
      nowMs: t0 + 320_000,
    });
    expect(nearStopRes).toHaveLength(0);

    // 2. Move far from destination (~11 km south) and establish new stationary anchor.
    const farFix = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.5,
      lng: 74.35,
      accuracyM: 12,
      capturedAt: new Date(t0 + 1000).toISOString(),
      sequence: 2,
    });
    expect(farFix.ok).toBe(true);
    if (!farFix.ok) throw new Error("Expected ok");

    const tAnchor = t0 + 400_000;
    await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: farFix.location,
      rawAccuracyM: 12,
      heartbeatOnly: false,
      nowMs: tAnchor,
    });

    // 3. Active CHAI flare suppresses UNPLANNED_STOP even after > 5 min.
    const chaiFlare = await gateway.flareService.createFlare(actor, {
      idempotencyKey: crypto.randomUUID(),
      flareType: "CHAI",
      lat: 31.5,
      lng: 74.35,
    });
    expect(chaiFlare.ok).toBe(true);
    if (!chaiFlare.ok) throw new Error("Expected flare ok");

    const withChai = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: farFix.location,
      rawAccuracyM: 12,
      heartbeatOnly: true,
      nowMs: tAnchor + 320_000,
    });
    expect(withChai).toHaveLength(0);

    // Resolve CHAI, add FUEL flare -> still suppressed.
    await gateway.flareService.resolveFlare(actor, { flareId: chaiFlare.flare.id });
    const fuelFlare = await gateway.flareService.createFlare(actor, {
      idempotencyKey: crypto.randomUUID(),
      flareType: "FUEL",
      lat: 31.5,
      lng: 74.35,
    });
    expect(fuelFlare.ok).toBe(true);
    if (!fuelFlare.ok) throw new Error("Expected fuel flare ok");

    const withFuel = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: farFix.location,
      rawAccuracyM: 12,
      heartbeatOnly: true,
      nowMs: tAnchor + 330_000,
    });
    expect(withFuel).toHaveLength(0);

    // 4. Resolve FUEL flare -> next stationary heartbeat triggers UNPLANNED_STOP once.
    await gateway.flareService.resolveFlare(actor, { flareId: fuelFlare.flare.id });
    const stopTriggered = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: farFix.location,
      rawAccuracyM: 12,
      heartbeatOnly: true,
      nowMs: tAnchor + 340_000,
    });
    expect(stopTriggered).toHaveLength(1);
    expect(stopTriggered[0]?.alert.alertType).toBe("UNPLANNED_STOP");
    expect(stopTriggered[0]?.alert.status).toBe("OPEN");

    // 5. Moving >= 40m resolves UNPLANNED_STOP.
    const movedFix = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.5015, // ~167m north
      lng: 74.35,
      accuracyM: 12,
      capturedAt: new Date(t0 + 2000).toISOString(),
      sequence: 3,
    });
    expect(movedFix.ok).toBe(true);
    if (!movedFix.ok) throw new Error("Expected moved fix ok");

    const movedRes = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: movedFix.location,
      rawAccuracyM: 12,
      heartbeatOnly: false,
      nowMs: tAnchor + 355_000,
    });
    expect(movedRes).toHaveLength(1);
    expect(movedRes[0]?.alert.status).toBe("RESOLVED");

    const openCount = await prisma.safetyAlert.count({
      where: { roomId: created.roomId, status: "OPEN" },
    });
    expect(openCount).toBe(0);
  });

  it("handles LOW_BATTERY, SIGNAL_LOST (suppressed before first fix, tick + recovery), and alert acknowledge/dismiss auth", async () => {
    const prisma = getPrismaClient();
    const { created, guardian } = await createSafeTripWithGuardian();
    const { created: otherRoom } = await createSafeTripWithGuardian();

    // 1. Before any GPS fix is ever sent, SIGNAL_LOST tick produces 0 alerts for this room.
    const preFixAlerts = await gateway.guardianAnomalyService.evaluateSignalLostTick(Date.now());
    expect(preFixAlerts.filter((a) => a.roomId === created.roomId)).toHaveLength(0);

    const actor = {
      participantId: created.participantId,
      roomId: created.roomId,
      role: "CREATOR" as const,
    };

    // 2. First fix with batteryPct = 10 (< 12) triggers LOW_BATTERY alert.
    const lowBatFix = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.52,
      lng: 74.35,
      accuracyM: 15,
      batteryPct: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    expect(lowBatFix.ok).toBe(true);
    if (!lowBatFix.ok) throw new Error("Expected ok");

    const lowBatAlerts = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: lowBatFix.location,
      rawAccuracyM: 15,
      heartbeatOnly: false,
    });
    expect(lowBatAlerts).toHaveLength(1);
    const lowBatId = lowBatAlerts[0]!.alert.id;
    expect(lowBatAlerts[0]!.alert.alertType).toBe("LOW_BATTERY");

    // 3. Cross-room actor cannot acknowledge alert -> 403.
    const crossAckRes = await fetch(
      `${baseUrl}/api/v1/trips/${created.roomId}/alerts/${lowBatId}/ack`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${otherRoom.sessionToken}`,
        },
        body: JSON.stringify({ action: "ACKNOWLEDGE" }),
      }
    );
    expect(crossAckRes.status).toBe(403);

    // 4. GUARDIAN acknowledges alert -> 200, visible as ACKNOWLEDGED in GET /state.
    const guardianAckRes = await fetch(
      `${baseUrl}/api/v1/trips/${created.roomId}/alerts/${lowBatId}/ack`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${guardian.sessionToken}`,
        },
        body: JSON.stringify({ action: "ACKNOWLEDGE" }),
      }
    );
    expect(guardianAckRes.status).toBe(200);
    const ackedBody = AcknowledgeSafetyAlertResponseSchema.parse(await guardianAckRes.json());
    expect(ackedBody.alert.status).toBe("ACKNOWLEDGED");

    const stateRes = await fetch(`${baseUrl}/api/v1/trips/${created.roomId}/state`, {
      headers: { Authorization: `Bearer ${guardian.sessionToken}` },
    });
    expect(stateRes.status).toBe(200);
    const snapshot = TripSnapshotSchema.parse(await stateRes.json());
    expect(snapshot.activeSafetyAlerts.some((a) => a.id === lowBatId && a.status === "ACKNOWLEDGED")).toBe(
      true
    );

    // 5. CREATOR dismisses alert -> DISMISSED and no longer in activeSafetyAlerts.
    const dismissRes = await fetch(
      `${baseUrl}/api/v1/trips/${created.roomId}/alerts/${lowBatId}/ack`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${created.sessionToken}`,
        },
        body: JSON.stringify({ action: "DISMISS" }),
      }
    );
    expect(dismissRes.status).toBe(200);
    expect(AcknowledgeSafetyAlertResponseSchema.parse(await dismissRes.json()).alert.status).toBe(
      "DISMISSED"
    );

    // 6. Backdate live_locations.received_at by 120s (> 90s) -> SIGNAL_LOST fires once and deduplicates.
    const staleReceivedAt = new Date(Date.now() - 120_000);
    await prisma.liveLocation.update({
      where: { participantId: created.participantId },
      data: { receivedAt: staleReceivedAt },
    });

    const sigTick1 = await gateway.guardianAnomalyService.evaluateSignalLostTick(Date.now());
    const roomSigAlerts = sigTick1.filter((a) => a.roomId === created.roomId);
    expect(roomSigAlerts).toHaveLength(1);
    expect(roomSigAlerts[0]?.alert.alertType).toBe("SIGNAL_LOST");

    const sigTick2 = await gateway.guardianAnomalyService.evaluateSignalLostTick(Date.now());
    expect(sigTick2.filter((a) => a.roomId === created.roomId)).toHaveLength(0);

    // 7. Fresh update resolves SIGNAL_LOST and also verifies battery >= 12 stays clean.
    const freshFix = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.521,
      lng: 74.351,
      accuracyM: 12,
      batteryPct: 45,
      capturedAt: new Date().toISOString(),
      sequence: 2,
    });
    expect(freshFix.ok).toBe(true);
    if (!freshFix.ok) throw new Error("Expected fresh fix ok");

    const recovered = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: created.roomId,
      participantId: created.participantId,
      location: freshFix.location,
      rawAccuracyM: 12,
      heartbeatOnly: false,
    });
    expect(recovered.some((a) => a.alert.alertType === "SIGNAL_LOST" && a.alert.status === "RESOLVED")).toBe(
      true
    );
  });

  it("serializes concurrent anomaly evaluations against purgeRoom('KILLED') leaving 0 safety_alerts rows", async () => {
    const prisma = getPrismaClient();
    const { created } = await createSafeTripWithGuardian();

    const actor = {
      participantId: created.participantId,
      roomId: created.roomId,
      role: "CREATOR" as const,
    };

    const seedFix = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.52,
      lng: 74.35,
      accuracyM: 12,
      batteryPct: 8,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    expect(seedFix.ok).toBe(true);
    if (!seedFix.ok) throw new Error("Expected seed fix ok");

    // Backdate received_at so evaluateSignalLostTick would also try to insert SIGNAL_LOST.
    await prisma.liveLocation.update({
      where: { participantId: created.participantId },
      data: { receivedAt: new Date(Date.now() - 120_000) },
    });

    // Race concurrent anomaly evaluations against atomic Kill Room purgeRoom().
    const [purgeResult] = await Promise.all([
      purgeRoom({
        getPrisma: getPrismaClient,
        roomId: created.roomId,
        reason: "KILLED",
        actorId: created.participantId,
        notifier: gateway,
      }),
      gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
        roomId: created.roomId,
        participantId: created.participantId,
        location: seedFix.location,
        rawAccuracyM: 12,
        heartbeatOnly: false,
      }),
      gateway.guardianAnomalyService.evaluateSignalLostTick(Date.now()),
    ]);

    expect(purgeResult.status).toBe("KILLED");

    // Regardless of lock arrival order, once settled there MUST be 0 rows in safety_alerts & live_locations.
    // Note: if an evaluation won FOR SHARE *before* purgeRoom acquired FOR UPDATE, purgeRoom deleted its row;
    // if purgeRoom won FOR UPDATE *first*, the evaluation saw status='KILLED' and inserted 0 rows.
    const [remainingAlerts, remainingLocations, roomRow] = await Promise.all([
      prisma.safetyAlert.count({ where: { roomId: created.roomId } }),
      prisma.liveLocation.count({ where: { roomId: created.roomId } }),
      prisma.tripRoom.findUnique({
        where: { id: created.roomId },
        select: { status: true, routeGeojson: true },
      }),
    ]);

    expect(remainingAlerts).toBe(0);
    expect(remainingLocations).toBe(0);
    expect(roomRow?.status).toBe("KILLED");
    expect(roomRow?.routeGeojson).toBeNull();
  });
});
