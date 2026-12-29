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
  JoinTripResponseSchema,
  ListInvitesResponseSchema,
  RemoveParticipantResponseSchema,
  RevokeInviteResponseSchema,
  ServerToClientEvents,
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

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

function extractInviteToken(inviteUrl: string): string {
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

function waitForDisconnect(socket: ClientSocket, timeoutMs = 8_000): Promise<string> {
  if (!socket.connected) return Promise.resolve("already-disconnected");
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for disconnect")), timeoutMs);
    socket.once("disconnect", (reason: string) => {
      clearTimeout(timer);
      resolve(reason);
    });
  });
}

describe("SAFE_TRIP per-guardian invites, listing, and isolated revocation (T2.3)", () => {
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

  beforeAll(async () => {
    const testEnv = {
      ...process.env,
      SESSION_JWT_SECRET:
        process.env["SESSION_JWT_SECRET"] && process.env["SESSION_JWT_SECRET"].length >= 32
          ? process.env["SESSION_JWT_SECRET"]
          : "t23-session-jwt-secret-key-0123456789abcdef0123456789",
      INVITE_HMAC_SECRET:
        process.env["INVITE_HMAC_SECRET"] && process.env["INVITE_HMAC_SECRET"].length >= 32
          ? process.env["INVITE_HMAC_SECRET"]
          : "t23-invite-hmac-secret-key-0123456789abcdef0123456789",
      CORS_ORIGIN: "http://localhost:3000",
      PUBLIC_WEB_URL: "http://localhost:3000",
    };

    // 1. Default shipped YAML server (SAFE_TRIP MUST remain disabled in production until T2.6).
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

    // 2. Test-only SAFE_TRIP-enabled server using an explicit in-memory config override.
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

  it("keeps SAFE_TRIP disabled (403 MODE_NOT_AVAILABLE) under the shipped configs/trip_policy.yaml", async () => {
    expect(shippedConfig.tripPolicy.room.enabled_modes).not.toContain("SAFE_TRIP");

    const res = await fetch(`${shippedBaseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "SAFE_TRIP",
        title: "Blocked Until Native Sender",
        creatorDisplayName: "Solo Traveler",
      }),
    });
    expect(res.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await res.json()).error.code).toBe("MODE_NOT_AVAILABLE");
  });

  it("creates SAFE_TRIP with shortCode:null & no GENERAL_JOIN invite, lists redacted guardian invites, enforces cross-room 403, and revokes an unjoined guardian invite cleanly", async () => {
    const prisma = getPrismaClient();

    // 1. Create two SAFE_TRIP rooms (Room A + Room B for cross-room isolation).
    const [resA, resB] = await Promise.all([
      fetch(`${baseUrl}/api/v1/trips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "SAFE_TRIP",
          title: "Evening Commute Home",
          creatorDisplayName: "Ayesha",
          ttlHours: 2,
        }),
      }),
      fetch(`${baseUrl}/api/v1/trips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "SAFE_TRIP",
          title: "Other Safe Trip",
          creatorDisplayName: "Sana",
          ttlHours: 2,
        }),
      }),
    ]);

    expect(resA.status).toBe(201);
    const roomA = CreateTripResponseSchema.parse(await resA.json());
    const roomB = CreateTripResponseSchema.parse(await resB.json());
    createdRoomIds.push(roomA.roomId, roomB.roomId);

    // SAFE_TRIP must NEVER generate a short code or a GENERAL_JOIN invite.
    expect(roomA.shortCode).toBeNull();
    expect(roomA.inviteUrl).toBeNull();
    expect(roomA.snapshot.shortCode).toBeNull();
    expect(await prisma.tripInvite.count({ where: { roomId: roomA.roomId } })).toBe(0);

    // Reject GENERAL_JOIN, useLimit > 1, and rotate:true on SAFE_TRIP.
    const badGeneral = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${roomA.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "GENERAL_JOIN" }),
    });
    expect(badGeneral.status).toBe(400);

    const badMultiUse = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${roomA.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "SAFE_TRIP_GUARDIAN", label: "Shared", useLimit: 3 }),
    });
    expect(badMultiUse.status).toBe(400);

    const badRotate = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${roomA.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "SAFE_TRIP_GUARDIAN", label: "Abbu", rotate: true }),
    });
    expect(badRotate.status).toBe(400);

    // 2. Issue 2 individual labeled SAFE_TRIP_GUARDIAN invites ("Guardian A", "Guardian B").
    const invARes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${roomA.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "SAFE_TRIP_GUARDIAN", label: "  Guardian A  " }),
    });
    const invBRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${roomA.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "SAFE_TRIP_GUARDIAN", label: "Guardian B" }),
    });

    expect(invARes.status).toBe(201);
    expect(invBRes.status).toBe(201);
    const invA = CreateInviteResponseSchema.parse(await invARes.json());
    const invB = CreateInviteResponseSchema.parse(await invBRes.json());
    expect(invA.shortCode).toBeNull();
    expect(invB.shortCode).toBeNull();
    expect(invA.inviteUrl).toContain("/join#t=");

    const tokenA = extractInviteToken(invA.inviteUrl);
    const tokenB = extractInviteToken(invB.inviteUrl);

    // Verify DB stores ONLY HMAC-SHA256 digest and useLimit = 1 (never plaintext tokens).
    const dbInvA = await prisma.tripInvite.findUniqueOrThrow({ where: { id: invA.inviteId } });
    expect(dbInvA.tokenDigest).not.toBe(tokenA);
    expect(dbInvA.tokenDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(dbInvA.useLimit).toBe(1);
    expect(dbInvA.label).toBe("Guardian A");

    // 3. List via GET /invitations: returns safe metadata only (zero tokenDigest/plaintext leakage).
    const listRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      headers: { Authorization: `Bearer ${roomA.sessionToken}` },
    });
    expect(listRes.status).toBe(200);
    const rawListText = await listRes.text();
    expect(rawListText).not.toContain(tokenA);
    expect(rawListText).not.toContain(tokenB);
    expect(rawListText).not.toContain(dbInvA.tokenDigest);
    expect(rawListText).not.toContain("tokenDigest");

    const parsedList = ListInvitesResponseSchema.parse(JSON.parse(rawListText));
    expect(parsedList.invitations).toHaveLength(2);
    expect(parsedList.invitations.map((i) => i.label)).toEqual(["Guardian A", "Guardian B"]);
    expect(parsedList.invitations.every((i) => i.status === "ACTIVE")).toBe(true);

    // Cross-room GET /invitations and DELETE /invitations/:inviteId return 403.
    const crossListRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      headers: { Authorization: `Bearer ${roomB.sessionToken}` },
    });
    expect(crossListRes.status).toBe(403);

    const crossRevokeRes = await fetch(
      `${baseUrl}/api/v1/trips/${roomB.roomId}/invitations/${invA.inviteId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${roomB.sessionToken}` },
      }
    );
    expect(crossRevokeRes.status).toBe(403);

    // 4. Revoke Guardian A's UNJOINED invite -> A's link fails (401), Guardian B still joins cleanly.
    const revokeUnjoinedRes = await fetch(
      `${baseUrl}/api/v1/trips/${roomA.roomId}/invitations/${invA.inviteId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${roomA.sessionToken}` },
      }
    );
    expect(revokeUnjoinedRes.status).toBe(200);
    const revokeUnjoined = RevokeInviteResponseSchema.parse(await revokeUnjoinedRes.json());
    expect(revokeUnjoined.inviteId).toBe(invA.inviteId);
    expect(revokeUnjoined.removedParticipantIds).toEqual([]);

    const joinARejected = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: tokenA,
        displayName: "Guardian A",
        requestedRole: "TRAVELER",
      }),
    });
    expect(joinARejected.status).toBe(401);

    // Guardian B joins cleanly with role authoritatively derived as GUARDIAN (even if TRAVELER requested).
    const joinBRes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: tokenB,
        displayName: "Guardian B",
        requestedRole: "TRAVELER",
      }),
    });
    expect(joinBRes.status).toBe(200);
    const guardianB = JoinTripResponseSchema.parse(await joinBRes.json());
    const memberB = guardianB.snapshot.participants.find((p) => p.id === guardianB.participantId);
    expect(memberB?.role).toBe("GUARDIAN");

    // Single-use enforcement: Guardian B's token cannot admit a second stranger.
    const secondUseB = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: tokenB,
        displayName: "Stranger Reuse",
      }),
    });
    expect(secondUseB.status).toBe(401);

    // GUARDIAN cannot list, create, or revoke invitations (403 FORBIDDEN).
    const guardianListRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      headers: { Authorization: `Bearer ${guardianB.sessionToken}` },
    });
    expect(guardianListRes.status).toBe(403);

    const guardianCreateRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guardianB.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "SAFE_TRIP_GUARDIAN", label: "Unauthorized" }),
    });
    expect(guardianCreateRes.status).toBe(403);

    const guardianRevokeRes = await fetch(
      `${baseUrl}/api/v1/trips/${roomA.roomId}/invitations/${invB.inviteId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${guardianB.sessionToken}` },
      }
    );
    expect(guardianRevokeRes.status).toBe(403);

    // Verify GET /invitations reflects A = REVOKED, B = CONSUMED with linked participant summary.
    const listAfterRes = await fetch(`${baseUrl}/api/v1/trips/${roomA.roomId}/invitations`, {
      headers: { Authorization: `Bearer ${roomA.sessionToken}` },
    });
    const listAfter = ListInvitesResponseSchema.parse(await listAfterRes.json());
    const itemA = listAfter.invitations.find((i) => i.id === invA.inviteId);
    const itemB = listAfter.invitations.find((i) => i.id === invB.inviteId);
    expect(itemA?.status).toBe("REVOKED");
    expect(itemB?.status).toBe("CONSUMED");
    expect(itemB?.joinedParticipants).toHaveLength(1);
    expect(itemB?.joinedParticipants[0]?.id).toBe(guardianB.participantId);
  });

  it("isolates revocation of joined guardians (via DELETE /invitations/:inviteId & DELETE /participants/:pid), blocks GUARDIAN location/flare writes, and enforces max-5 guardian cap under FOR UPDATE", async () => {
    // 1. Create SAFE_TRIP room + 3 guardian invites (A, B, C).
    const createRes = await fetch(`${baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "SAFE_TRIP",
        title: "Solo Airport Cab",
        creatorDisplayName: "Traveler",
        ttlHours: 2,
      }),
    });
    const room = CreateTripResponseSchema.parse(await createRes.json());
    createdRoomIds.push(room.roomId);

    const issueGuardianInvite = async (label: string) => {
      const res = await fetch(`${baseUrl}/api/v1/trips/${room.roomId}/invitations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${room.sessionToken}`,
        },
        body: JSON.stringify({ purpose: "SAFE_TRIP_GUARDIAN", label }),
      });
      expect(res.status).toBe(201);
      return CreateInviteResponseSchema.parse(await res.json());
    };

    const [invA, invB, invC] = await Promise.all([
      issueGuardianInvite("Guardian A"),
      issueGuardianInvite("Guardian B"),
      issueGuardianInvite("Guardian C"),
    ]);

    const joinGuardian = async (inviteUrl: string, displayName: string) => {
      const res = await fetch(`${baseUrl}/api/v1/trips/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inviteToken: extractInviteToken(inviteUrl),
          displayName,
        }),
      });
      expect(res.status).toBe(200);
      return JoinTripResponseSchema.parse(await res.json());
    };

    const [gA, gB, gC] = await Promise.all([
      joinGuardian(invA.inviteUrl, "Guardian A"),
      joinGuardian(invB.inviteUrl, "Guardian B"),
      joinGuardian(invC.inviteUrl, "Guardian C"),
    ]);

    // Connect sockets for A, B, and C.
    const sockA = connectSocket(gA.sessionToken, room.roomId);
    const sockB = connectSocket(gB.sessionToken, room.roomId);
    const sockC = connectSocket(gC.sessionToken, room.roomId);
    await Promise.all([
      waitForEvent(sockA, ServerToClientEvents.TRIP_STATE),
      waitForEvent(sockB, ServerToClientEvents.TRIP_STATE),
      waitForEvent(sockC, ServerToClientEvents.TRIP_STATE),
    ]);

    // 2. Verify GUARDIAN is blocked from location:update AND roadflare:create (FORBIDDEN).
    const locErrP = waitForEvent<{ code: string }>(sockA, ServerToClientEvents.ERROR);
    sockA.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.5204,
      lng: 74.3587,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    expect((await locErrP).code).toBe("FORBIDDEN");

    const flareAck = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      sockA.emit(
        ClientToServerEvents.ROADFLARE_CREATE,
        {
          idempotencyKey: crypto.randomUUID(),
          flareType: "WAIT_UP",
          lat: 31.5204,
          lng: 74.3587,
        },
        (res: { ok: boolean; error?: string }) => resolve(res)
      );
    });
    expect(flareAck).toEqual({ ok: false, error: "FORBIDDEN" });

    // 3. Revoke Guardian A via DELETE /invitations/:inviteId -> A disconnected & blocked; B & C stay connected!
    const aRemovedErrP = waitForEvent<{ code: string }>(sockA, ServerToClientEvents.ERROR);
    const aDisconnectP = waitForDisconnect(sockA);

    const revokeARes = await fetch(
      `${baseUrl}/api/v1/trips/${room.roomId}/invitations/${invA.inviteId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${room.sessionToken}` },
      }
    );
    expect(revokeARes.status).toBe(200);
    const revokeA = RevokeInviteResponseSchema.parse(await revokeARes.json());
    expect(revokeA.removedParticipantIds).toEqual([gA.participantId]);

    expect((await aRemovedErrP).code).toBe("PARTICIPANT_REMOVED");
    await aDisconnectP;
    expect(sockA.connected).toBe(false);

    // A gets 403 on GET /state and cannot rejoin with old link.
    const stateARes = await fetch(`${baseUrl}/api/v1/trips/${room.roomId}/state`, {
      headers: { Authorization: `Bearer ${gA.sessionToken}` },
    });
    expect(stateARes.status).toBe(403);

    const rejoinARes = await fetch(`${baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: extractInviteToken(invA.inviteUrl),
        displayName: "Guardian A Retry",
      }),
    });
    expect(rejoinARes.status).toBe(401);

    // CRITICAL: Guardian B and Guardian C stay connected and unaffected!
    expect(sockB.connected).toBe(true);
    expect(sockC.connected).toBe(true);
    const stateBRes = await fetch(`${baseUrl}/api/v1/trips/${room.roomId}/state`, {
      headers: { Authorization: `Bearer ${gB.sessionToken}` },
    });
    expect(stateBRes.status).toBe(200);

    // 4. Remove Guardian B via DELETE /participants/:pid -> returns rotatedInvite:null, disconnects B only, C stays intact!
    const bDisconnectP = waitForDisconnect(sockB);
    const removeBRes = await fetch(
      `${baseUrl}/api/v1/trips/${room.roomId}/participants/${gB.participantId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${room.sessionToken}` },
      }
    );
    expect(removeBRes.status).toBe(200);
    const removeB = RemoveParticipantResponseSchema.parse(await removeBRes.json());
    expect(removeB.rotatedInvite).toBeNull();

    await bDisconnectP;
    expect(sockB.connected).toBe(false);
    expect(sockC.connected).toBe(true);

    const stateCRes = await fetch(`${baseUrl}/api/v1/trips/${room.roomId}/state`, {
      headers: { Authorization: `Bearer ${gC.sessionToken}` },
    });
    expect(stateCRes.status).toBe(200);

    // 5. Concurrent SAFE_TRIP_GUARDIAN joins respect safe_trip_max_guardians: 5 under FOR UPDATE.
    // Guardian C is currently 1 active guardian -> fire 6 concurrent joins -> strictly 4 succeed, 2 get 409!
    const extraInvites = await Promise.all([
      issueGuardianInvite("G4"),
      issueGuardianInvite("G5"),
      issueGuardianInvite("G6"),
      issueGuardianInvite("G7"),
      issueGuardianInvite("G8"),
      issueGuardianInvite("G9"),
    ]);

    const concurrentStatuses = await Promise.all(
      extraInvites.map(async (inv, idx) => {
        const res = await fetch(`${baseUrl}/api/v1/trips/join`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            inviteToken: extractInviteToken(inv.inviteUrl),
            displayName: `Concurrent Guardian ${idx + 1}`,
          }),
        });
        return res.status;
      })
    );

    const joinedCount = concurrentStatuses.filter((s) => s === 200).length;
    const capRejectedCount = concurrentStatuses.filter((s) => s === 409).length;
    expect(joinedCount).toBe(4); // 1 existing (C) + 4 new = 5 max
    expect(capRejectedCount).toBe(2);

    // 6. Short-code preview/join can never access a SAFE_TRIP room.
    const shortCodeAttempt = await fetch(`${baseUrl}/api/v1/trips/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shortCode: "K7M4P9" }),
    });
    expect([403, 404]).toContain(shortCodeAttempt.status);
  });
});
