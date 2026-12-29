import crypto from "node:crypto";
import dotenv from "dotenv";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CreateTripResponseSchema,
  ErrorEnvelopeSchema,
  JoinTripResponseSchema,
  PreviewTripResponseSchema,
  TripSnapshotSchema,
} from "@rastalive/contracts";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadAppConfig, type AppConfig } from "../../config";
import { closeDatabaseClient, getPgPool, getPrismaClient } from "../../db/prisma";
import { computeInviteTokenDigest, generateInviteToken } from "../invitation/inviteCrypto";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

interface ServerHandle {
  baseUrl: string;
  config: AppConfig;
  close: () => Promise<void>;
}

async function startTestApi(capOverride?: Partial<AppConfig["tripPolicy"]["capacity_initial_caps"]>): Promise<ServerHandle> {
  const baseConfig = loadAppConfig();
  const config: AppConfig = capOverride
    ? {
        ...baseConfig,
        tripPolicy: {
          ...baseConfig.tripPolicy,
          capacity_initial_caps: {
            ...baseConfig.tripPolicy.capacity_initial_caps,
            ...capOverride,
          },
        },
      }
    : baseConfig;

  const app = createApp({ corsOrigin: config.env.corsOrigin, config });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    config,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function extractTokenFromInviteUrl(inviteUrl: string): string {
  const idx = inviteUrl.indexOf("#t=");
  if (idx === -1) throw new Error("Invite URL missing #t= fragment");
  return decodeURIComponent(inviteUrl.slice(idx + 3));
}

describe("Trip room REST lifecycle, auth, isolation & FOR UPDATE capacity (T1.2)", () => {
  const createdRoomIds: string[] = [];
  const servers: ServerHandle[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.close();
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

  it("rejects SAFE_TRIP with 403 MODE_NOT_AVAILABLE per configs/trip_policy.yaml", async () => {
    const api = await startTestApi();
    servers.push(api);

    const res = await fetch(`${api.baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "SAFE_TRIP",
        title: "Blocked Safe Trip",
        creatorDisplayName: "Traveler",
      }),
    });

    expect(res.status).toBe(403);
    const err = ErrorEnvelopeSchema.parse(await res.json());
    expect(err.error.code).toBe("MODE_NOT_AVAILABLE");
  });

  it("creates CONVOY room, stores only HMAC digest, supports preview/join by token & normalized shortCode, and enforces cross-room 403", async () => {
    const api = await startTestApi();
    servers.push(api);
    const prisma = getPrismaClient();

    // 1. Create CONVOY Room A
    const createARes = await fetch(`${api.baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "CONVOY",
        title: "Faisalabad to Lahore Convoy",
        creatorDisplayName: "Lead Car",
        vehicleType: "CAR",
        ttlHours: 4,
        destination: { label: "Lahore Ring Road", lat: 31.4673, lng: 74.2659 },
      }),
    });
    expect(createARes.status).toBe(201);
    const roomA = CreateTripResponseSchema.parse(await createARes.json());
    createdRoomIds.push(roomA.roomId);

    expect(roomA.shortCode).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    expect(roomA.snapshot.shortCode).toBe(roomA.shortCode);
    expect(roomA.inviteUrl).toContain("/join#t=");

    // Verify DB stores ONLY HMAC-SHA256 digest (never plaintext token)
    const rawTokenA = extractTokenFromInviteUrl(roomA.inviteUrl!);
    const dbInvite = await prisma.tripInvite.findFirstOrThrow({
      where: { roomId: roomA.roomId },
    });
    expect(dbInvite.tokenDigest).not.toBe(rawTokenA);
    expect(dbInvite.tokenDigest).toBe(
      computeInviteTokenDigest(rawTokenA, api.config.env.inviteHmacSecret)
    );

    // 2. Preview by inviteToken and by lowercase/whitespace shortCode
    const previewByTokenRes = await fetch(`${api.baseUrl}/api/v1/trips/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: rawTokenA }),
    });
    expect(previewByTokenRes.status).toBe(200);
    const previewA = PreviewTripResponseSchema.parse(await previewByTokenRes.json());
    expect(previewA.title).toBe("Faisalabad to Lahore Convoy");
    expect(previewA.mode).toBe("CONVOY");

    const previewByCodeRes = await fetch(`${api.baseUrl}/api/v1/trips/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shortCode: `  ${roomA.shortCode!.toLowerCase()}  ` }),
    });
    expect(previewByCodeRes.status).toBe(200);
    expect(PreviewTripResponseSchema.parse(await previewByCodeRes.json()).title).toBe(
      "Faisalabad to Lahore Convoy"
    );

    // 3. Join by lowercase shortCode (attempting to pass bogus `role: "CREATOR"` which must be ignored)
    const joinRes = await fetch(`${api.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shortCode: ` ${roomA.shortCode!.toLowerCase()} `,
        displayName: "Tail Car",
        role: "CREATOR",
        vehicleType: "CAR",
      }),
    });
    expect(joinRes.status).toBe(200);
    const joined = JoinTripResponseSchema.parse(await joinRes.json());
    expect(joined.roomId).toBe(roomA.roomId);
    // Non-creator snapshot must hide shortCode
    expect(joined.snapshot.shortCode).toBeNull();
    const joinedMember = joined.snapshot.participants.find((p) => p.id === joined.participantId);
    expect(joinedMember?.role).toBe("TRAVELER");

    // 4. GUIDE_JOIN invite derives GUIDE strictly from DB purpose even if client asks for VIEWER
    const guideRawToken = generateInviteToken(24);
    await prisma.tripInvite.create({
      data: {
        roomId: roomA.roomId,
        purpose: "GUIDE_JOIN",
        tokenDigest: computeInviteTokenDigest(guideRawToken, api.config.env.inviteHmacSecret),
        issuedById: roomA.participantId,
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      },
    });
    const guideJoinRes = await fetch(`${api.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inviteToken: guideRawToken,
        displayName: "Local Guide",
        requestedRole: "VIEWER",
      }),
    });
    expect(guideJoinRes.status).toBe(200);
    const guideJoined = JoinTripResponseSchema.parse(await guideJoinRes.json());
    const guideDto = guideJoined.snapshot.participants.find(
      (p) => p.id === guideJoined.participantId
    );
    expect(guideDto?.role).toBe("GUIDE");

    // 5. GET /trips/:id/state — creator sees shortCode, traveler does not
    const creatorStateRes = await fetch(`${api.baseUrl}/api/v1/trips/${roomA.roomId}/state`, {
      headers: { Authorization: `Bearer ${roomA.sessionToken}` },
    });
    expect(creatorStateRes.status).toBe(200);
    expect(TripSnapshotSchema.parse(await creatorStateRes.json()).shortCode).toBe(roomA.shortCode);

    const travelerStateRes = await fetch(`${api.baseUrl}/api/v1/trips/${roomA.roomId}/state`, {
      headers: { Authorization: `Bearer ${joined.sessionToken}` },
    });
    expect(travelerStateRes.status).toBe(200);
    expect(TripSnapshotSchema.parse(await travelerStateRes.json()).shortCode).toBeNull();

    // 6. Cross-room 403 isolation (both existing Room B and random non-existent UUID -> identical 403)
    const createBRes = await fetch(`${api.baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "CONVOY",
        title: "Separate Room B",
        creatorDisplayName: "Other Lead",
      }),
    });
    const roomB = CreateTripResponseSchema.parse(await createBRes.json());
    createdRoomIds.push(roomB.roomId);

    const crossExisting = await fetch(`${api.baseUrl}/api/v1/trips/${roomB.roomId}/state`, {
      headers: { Authorization: `Bearer ${roomA.sessionToken}` },
    });
    expect(crossExisting.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await crossExisting.json()).error.code).toBe("FORBIDDEN");

    const crossMissing = await fetch(
      `${api.baseUrl}/api/v1/trips/${crypto.randomUUID()}/state`,
      {
        headers: { Authorization: `Bearer ${roomA.sessionToken}` },
      }
    );
    expect(crossMissing.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await crossMissing.json()).error.code).toBe("FORBIDDEN");

    // 7. Removed participant rejected with 403 PARTICIPANT_REMOVED
    await prisma.tripParticipant.update({
      where: { id: joined.participantId },
      data: { status: "REMOVED" },
    });
    const removedStateRes = await fetch(`${api.baseUrl}/api/v1/trips/${roomA.roomId}/state`, {
      headers: { Authorization: `Bearer ${joined.sessionToken}` },
    });
    expect(removedStateRes.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await removedStateRes.json()).error.code).toBe(
      "PARTICIPANT_REMOVED"
    );
  });

  it("enforces room capacity under concurrent joins using SELECT ... FOR UPDATE", async () => {
    // Cap senders at 3 (1 creator + 2 joiners) and fire 5 simultaneous join requests.
    const api = await startTestApi({ convoy_max_senders: 3 });
    servers.push(api);
    const prisma = getPrismaClient();

    const createRes = await fetch(`${api.baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "CONVOY",
        title: "Concurrency Cap Room",
        creatorDisplayName: "Creator",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = CreateTripResponseSchema.parse(await createRes.json());
    createdRoomIds.push(created.roomId);
    const rawToken = extractTokenFromInviteUrl(created.inviteUrl!);

    const attempts = Array.from({ length: 5 }, (_, idx) =>
      fetch(`${api.baseUrl}/api/v1/trips/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inviteToken: rawToken,
          displayName: `Racer-${idx + 1}`,
          requestedRole: "TRAVELER",
        }),
      }).then(async (res) => ({ status: res.status, body: await res.json() }))
    );

    const results = await Promise.all(attempts);
    const succeeded = results.filter((r) => r.status === 200);
    const capacityRejected = results.filter((r) => r.status === 409);

    expect(succeeded).toHaveLength(2);
    expect(capacityRejected).toHaveLength(3);
    for (const rej of capacityRejected) {
      expect(ErrorEnvelopeSchema.parse(rej.body).error.code).toBe("ROOM_CAPACITY_REACHED");
    }

    const totalJoinedSenders = await prisma.tripParticipant.count({
      where: {
        roomId: created.roomId,
        status: "JOINED",
        role: { in: ["CREATOR", "TRAVELER"] },
      },
    });
    expect(totalJoinedSenders).toBe(3);
  });

  it("rejects invalid, revoked, expired invites (401) and ended/expired rooms (410)", async () => {
    const api = await startTestApi();
    servers.push(api);
    const prisma = getPrismaClient();

    // Unknown token -> 401 INVITE_INVALID
    const unknownRes = await fetch(`${api.baseUrl}/api/v1/trips/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: generateInviteToken(24) }),
    });
    expect(unknownRes.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await unknownRes.json()).error.code).toBe("INVITE_INVALID");

    // Create a room, then test revoked invite and expired invite
    const createRes = await fetch(`${api.baseUrl}/api/v1/trips`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "CONVOY",
        title: "Expiry & Revoke Room",
        creatorDisplayName: "Lead",
      }),
    });
    const created = CreateTripResponseSchema.parse(await createRes.json());
    createdRoomIds.push(created.roomId);
    const initialToken = extractTokenFromInviteUrl(created.inviteUrl!);

    // Revoke initial invite
    await prisma.tripInvite.updateMany({
      where: { roomId: created.roomId },
      data: { revokedAt: new Date() },
    });

    const revokedPreview = await fetch(`${api.baseUrl}/api/v1/trips/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: initialToken }),
    });
    expect(revokedPreview.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await revokedPreview.json()).error.code).toBe(
      "INVITE_INVALID"
    );

    const revokedJoin = await fetch(`${api.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: initialToken, displayName: "Latecomer" }),
    });
    expect(revokedJoin.status).toBe(401);

    // Expired invite -> 401 INVITE_INVALID
    const expiredToken = generateInviteToken(24);
    await prisma.tripInvite.create({
      data: {
        roomId: created.roomId,
        purpose: "GENERAL_JOIN",
        tokenDigest: computeInviteTokenDigest(expiredToken, api.config.env.inviteHmacSecret),
        issuedById: created.participantId,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const expiredInviteJoin = await fetch(`${api.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: expiredToken, displayName: "ExpiredUser" }),
    });
    expect(expiredInviteJoin.status).toBe(401);

    // Killed/ended room -> 410 TRIP_ENDED on preview, join, and state
    await prisma.tripRoom.update({
      where: { id: created.roomId },
      data: { status: "KILLED", killedAt: new Date() },
    });

    const endedPreview = await fetch(`${api.baseUrl}/api/v1/trips/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: initialToken }),
    });
    expect(endedPreview.status).toBe(410);
    expect(ErrorEnvelopeSchema.parse(await endedPreview.json()).error.code).toBe("TRIP_ENDED");

    const endedJoin = await fetch(`${api.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: initialToken, displayName: "AfterKill" }),
    });
    expect(endedJoin.status).toBe(410);
    expect(ErrorEnvelopeSchema.parse(await endedJoin.json()).error.code).toBe("TRIP_ENDED");

    const endedState = await fetch(`${api.baseUrl}/api/v1/trips/${created.roomId}/state`, {
      headers: { Authorization: `Bearer ${created.sessionToken}` },
    });
    expect(endedState.status).toBe(410);
    expect(ErrorEnvelopeSchema.parse(await endedState.json()).error.code).toBe("TRIP_ENDED");
  });
});
