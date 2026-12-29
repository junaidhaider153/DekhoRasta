import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CreateInviteResponseSchema,
  CreateTripResponseSchema,
  DeletePushSubscriptionResponseSchema,
  JoinTripResponseSchema,
  RegisterPushSubscriptionResponseSchema,
} from "@rastalive/contracts";
import dotenv from "dotenv";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadAppConfig, type AppConfig } from "../../config";
import { closeDatabaseClient, getPrismaClient } from "../../db/prisma";
import {
  attachRealtimeGateway,
  type RealtimeGatewayHandle,
} from "../realtime/realtimeGateway";
import { purgeRoom } from "../trip-room/purgeRoom";
import type {
  AdvisoryPushPayload,
  ExpoPushTarget,
  PushDeliveryAdapter,
  PushSendResult,
  WebPushTarget,
} from "./pushDeliveryService";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

function extractInviteToken(inviteUrl: string): string {
  const parsed = new URL(inviteUrl);
  const params = new URLSearchParams(parsed.hash.slice(1));
  const token = params.get("t");
  if (!token) throw new Error("Missing #t= token in inviteUrl");
  return token;
}

class RecordingPushAdapter implements PushDeliveryAdapter {
  public webCalls: Array<{ target: WebPushTarget; payload: AdvisoryPushPayload }> = [];
  public expoCalls: Array<{ target: ExpoPushTarget; payload: AdvisoryPushPayload }> = [];
  public staleEndpoints = new Set<string>();
  public staleExpoTokens = new Set<string>();

  public reset(): void {
    this.webCalls = [];
    this.expoCalls = [];
    this.staleEndpoints.clear();
    this.staleExpoTokens.clear();
  }

  public async sendWebPush(
    target: WebPushTarget,
    payload: AdvisoryPushPayload
  ): Promise<PushSendResult> {
    this.webCalls.push({ target, payload });
    if (this.staleEndpoints.has(target.endpoint)) {
      return { ok: false, stale: true, statusCode: 410 };
    }
    return { ok: true, statusCode: 201 };
  }

  public async sendExpoPush(
    target: ExpoPushTarget,
    payload: AdvisoryPushPayload
  ): Promise<PushSendResult> {
    this.expoCalls.push({ target, payload });
    if (this.staleExpoTokens.has(target.expoPushToken)) {
      return { ok: false, stale: true, statusCode: 200 };
    }
    return { ok: true, statusCode: 200 };
  }
}

describe("push_subscriptions CRUD, guardian push delivery, pruning, and cleanup (T2.5)", () => {
  let safeTripConfig: AppConfig;
  let server: http.Server;
  let gateway: RealtimeGatewayHandle;
  let baseUrl: string;
  const mockAdapter = new RecordingPushAdapter();
  const createdRoomIds: string[] = [];

  async function createSafeTrip() {
    const res = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "SAFE_TRIP",
        title: "T2.5 Push Safe Trip",
        creatorDisplayName: "Traveler",
      }),
    });
    expect(res.status).toBe(201);
    const created = CreateTripResponseSchema.parse(await res.json());
    createdRoomIds.push(created.roomId);
    return created;
  }

  async function inviteAndJoinGuardian(roomId: string, creatorToken: string, label: string) {
    const invRes = await fetch(`${baseUrl}/api/v1/trips/${roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${creatorToken}`,
      },
      body: JSON.stringify({ purpose: "SAFE_TRIP_GUARDIAN", label }),
    });
    expect(invRes.status).toBe(201);
    const invite = CreateInviteResponseSchema.parse(await invRes.json());

    const joinRes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: extractInviteToken(invite.inviteUrl),
        displayName: label,
      }),
    });
    expect(joinRes.status).toBe(200);
    const joined = JoinTripResponseSchema.parse(await joinRes.json());
    return { invite, joined };
  }

  beforeAll(async () => {
    const testEnv = {
      ...process.env,
      SESSION_JWT_SECRET:
        process.env["SESSION_JWT_SECRET"] && process.env["SESSION_JWT_SECRET"].length >= 32
          ? process.env["SESSION_JWT_SECRET"]
          : "t25-session-jwt-secret-key-0123456789abcdef0123456789",
      INVITE_HMAC_SECRET:
        process.env["INVITE_HMAC_SECRET"] && process.env["INVITE_HMAC_SECRET"].length >= 32
          ? process.env["INVITE_HMAC_SECRET"]
          : "t25-invite-hmac-secret-key-0123456789abcdef0123456789",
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
      pushAdapter: mockAdapter,
      rateLimits: { enabled: false },
    });
    server = http.createServer(app);
    gateway = attachRealtimeGateway(server, {
      config: safeTripConfig,
      getPrisma: getPrismaClient,
      pushAdapter: mockAdapter,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    mockAdapter.reset();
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

  it("enforces POST/DELETE /push-subscriptions auth, cross-room 403, deduplication, and payload validation", async () => {
    const prisma = getPrismaClient();
    const roomA = await createSafeTrip();
    const roomB = await createSafeTrip();
    const { joined: guardianA } = await inviteAndJoinGuardian(
      roomA.roomId,
      roomA.sessionToken,
      "Abbu"
    );

    const webBody = {
      channel: "WEB_PUSH",
      endpoint: "https://fcm.googleapis.com/fcm/send/guardian-a-sub-1",
      keys: {
        p256dh:
          "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
        auth: "tBHItJI5svbpez7KI4CCXg",
      },
    };

    // Register WEB_PUSH -> 201.
    const reg1 = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/push-subscriptions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guardianA.sessionToken}`,
      },
      body: JSON.stringify(webBody),
    });
    expect(reg1.status).toBe(201);
    const sub1 = RegisterPushSubscriptionResponseSchema.parse(await reg1.json());

    // Re-registering same endpoint updates in place (no duplicate row).
    const reg2 = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/push-subscriptions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guardianA.sessionToken}`,
      },
      body: JSON.stringify(webBody),
    });
    expect(reg2.status).toBe(201);
    const sub2 = RegisterPushSubscriptionResponseSchema.parse(await reg2.json());
    expect(sub2.subscriptionId).toBe(sub1.subscriptionId);

    // Cross-room caller -> 403.
    const crossRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/push-subscriptions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${roomB.sessionToken}`,
      },
      body: JSON.stringify(webBody),
    });
    expect(crossRes.status).toBe(403);

    // Invalid HTTP endpoint -> 400.
    const badRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/push-subscriptions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guardianA.sessionToken}`,
      },
      body: JSON.stringify({ ...webBody, endpoint: "http://insecure.local/push" }),
    });
    expect(badRes.status).toBe(400);

    // DELETE removes subscription cleanly.
    const delRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/push-subscriptions`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guardianA.sessionToken}`,
      },
      body: JSON.stringify({ subscriptionId: sub1.subscriptionId }),
    });
    expect(delRes.status).toBe(200);
    expect(DeletePushSubscriptionResponseSchema.parse(await delRes.json()).deletedCount).toBe(1);
    expect(await prisma.pushSubscription.count({ where: { roomId: roomA.roomId } })).toBe(0);
  });

  it("delivers advisory-only payloads to active GUARDIANs (zero coords/tokens), auto-prunes stale 410/DeviceNotRegistered subscriptions, and wipes on revocation & purgeRoom()", async () => {
    const prisma = getPrismaClient();
    const room = await createSafeTrip();

    const gHealthy = await inviteAndJoinGuardian(room.roomId, room.sessionToken, "Guardian Healthy");
    const gStaleWeb = await inviteAndJoinGuardian(room.roomId, room.sessionToken, "Guardian StaleWeb");
    const gStaleExpo = await inviteAndJoinGuardian(room.roomId, room.sessionToken, "Guardian StaleExpo");
    const gKeep = await inviteAndJoinGuardian(room.roomId, room.sessionToken, "Guardian Keep");

    const healthyEndpoint = "https://fcm.googleapis.com/fcm/send/healthy-sub-001";
    const staleEndpoint = "https://fcm.googleapis.com/fcm/send/stale-410-sub-002";
    const staleExpoToken = "ExponentPushToken[staleDevice999]";
    const keepExpoToken = "ExponentPushToken[healthyKeep888]";
    const creatorEndpoint = "https://fcm.googleapis.com/fcm/send/creator-sub-should-not-get-guardian-push";

    mockAdapter.staleEndpoints.add(staleEndpoint);
    mockAdapter.staleExpoTokens.add(staleExpoToken);

    const sampleKeys = {
      p256dh:
        "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    };

    // Register subscriptions for guardians + creator.
    for (const [token, body] of [
      [gHealthy.joined.sessionToken, { channel: "WEB_PUSH", endpoint: healthyEndpoint, keys: sampleKeys }],
      [gStaleWeb.joined.sessionToken, { channel: "WEB_PUSH", endpoint: staleEndpoint, keys: sampleKeys }],
      [gStaleExpo.joined.sessionToken, { channel: "EXPO_PUSH", expoPushToken: staleExpoToken }],
      [gKeep.joined.sessionToken, { channel: "EXPO_PUSH", expoPushToken: keepExpoToken }],
      [room.sessionToken, { channel: "WEB_PUSH", endpoint: creatorEndpoint, keys: sampleKeys }],
    ] as const) {
      const res = await fetch(`${baseUrl}/api/v1/trips/${room.roomId}/push-subscriptions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
    }

    // Trigger a real LOW_BATTERY advisory alert.
    const actor = {
      participantId: room.participantId,
      roomId: room.roomId,
      role: "CREATOR" as const,
    };
    const fix = await gateway.locationService.handleLocationUpdate(actor, {
      lat: 31.520412,
      lng: 74.358741,
      accuracyM: 12,
      batteryPct: 9,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    expect(fix.ok).toBe(true);
    if (!fix.ok) throw new Error("Expected ok");

    const emitted = await gateway.guardianAnomalyService.evaluateAfterLocationUpdate({
      roomId: room.roomId,
      participantId: room.participantId,
      location: fix.location,
      rawAccuracyM: 12,
      heartbeatOnly: false,
    });
    expect(emitted).toHaveLength(1);

    // Wait briefly for async push delivery + stale pruning to settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 400));

    // Only GUARDIAN subscriptions received push (NOT creator).
    expect(mockAdapter.webCalls.map((c) => c.target.endpoint).sort()).toEqual(
      [healthyEndpoint, staleEndpoint].sort()
    );
    expect(mockAdapter.expoCalls.map((c) => c.target.expoPushToken).sort()).toEqual(
      [keepExpoToken, staleExpoToken].sort()
    );

    // Verify every delivered payload is calm advisory text with ZERO raw coordinates or secrets.
    for (const call of [...mockAdapter.webCalls, ...mockAdapter.expoCalls]) {
      const serialized = JSON.stringify(call.payload);
      expect(call.payload.body.toLowerCase()).toContain("check in");
      expect(serialized).not.toContain("31.5204");
      expect(serialized).not.toContain("74.3587");
      expect(serialized).not.toContain("#t=");
    }

    // Stale 410 and DeviceNotRegistered subscriptions were auto-pruned; healthy ones remain.
    const afterPrune = await prisma.pushSubscription.findMany({
      where: { roomId: room.roomId },
      select: { endpoint: true, expoPushToken: true },
    });
    expect(afterPrune.some((s) => s.endpoint === staleEndpoint)).toBe(false);
    expect(afterPrune.some((s) => s.expoPushToken === staleExpoToken)).toBe(false);
    expect(afterPrune.some((s) => s.endpoint === healthyEndpoint)).toBe(true);
    expect(afterPrune.some((s) => s.expoPushToken === keepExpoToken)).toBe(true);

    // Revoking gHealthy's invite wipes ONLY gHealthy's push_subscriptions, leaving gKeep intact.
    const revokeRes = await fetch(
      `${baseUrl}/api/v1/trips/${room.roomId}/invitations/${gHealthy.invite.inviteId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${room.sessionToken}` },
      }
    );
    expect(revokeRes.status).toBe(200);

    expect(
      await prisma.pushSubscription.count({
        where: { participantId: gHealthy.joined.participantId },
      })
    ).toBe(0);
    expect(
      await prisma.pushSubscription.count({
        where: { participantId: gKeep.joined.participantId },
      })
    ).toBe(1);

    // purgeRoom("KILLED") wipes ALL remaining push_subscriptions for the room to 0.
    await purgeRoom({
      getPrisma: getPrismaClient,
      roomId: room.roomId,
      reason: "KILLED",
      actorId: room.participantId,
      notifier: gateway,
    });

    expect(await prisma.pushSubscription.count({ where: { roomId: room.roomId } })).toBe(0);
  });
});
