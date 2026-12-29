import dotenv from "dotenv";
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
  LocationClearedEventSchema,
  ParticipantStatusEventSchema,
  RemoveParticipantResponseSchema,
  ServerToClientEvents,
  TripErrorPayloadSchema,
} from "@rastalive/contracts";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadAppConfig, type AppConfig } from "../../config";
import { closeDatabaseClient, getPgPool, getPrismaClient } from "../../db/prisma";
import { computeInviteTokenDigest } from "../invitation/inviteCrypto";
import {
  attachRealtimeGateway,
  type RealtimeGatewayHandle,
} from "../realtime/realtimeGateway";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

interface MembershipRig {
  baseUrl: string;
  config: AppConfig;
  gateway: RealtimeGatewayHandle;
  clients: ClientSocket[];
  connectAndHydrate: (token: string, roomId: string) => Promise<ClientSocket>;
  close: () => Promise<void>;
}

async function startRig(): Promise<MembershipRig> {
  const config = loadAppConfig();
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

  const connectAndHydrate = async (token: string, roomId: string): Promise<ClientSocket> => {
    const client = createClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { token, roomId },
    });
    clients.push(client);
    await waitForEvent<unknown>(client, ServerToClientEvents.TRIP_STATE);
    return client;
  };

  return {
    baseUrl,
    config,
    gateway,
    clients,
    connectAndHydrate,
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

function extractToken(inviteUrl: string): string {
  const idx = inviteUrl.indexOf("#t=");
  if (idx === -1) throw new Error("Missing #t=");
  return decodeURIComponent(inviteUrl.slice(idx + 3));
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

async function joinRoom(baseUrl: string, shortCode: string, displayName: string) {
  const res = await fetch(`${baseUrl}/api/v1/trips/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      shortCode,
      displayName,
      requestedRole: "TRAVELER",
      vehicleType: "CAR",
    }),
  });
  expect(res.status).toBe(200);
  return JoinTripResponseSchema.parse(await res.json());
}

describe("Leave, Remove participant, and Invite Rotation (T1.7)", () => {
  const createdRoomIds: string[] = [];
  const rigs: MembershipRig[] = [];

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

  it("supports self-leave (deleting live_locations, disconnecting socket, blocking subsequent GET /state) and rejects creator self-delete & unauthorized/cross-room removals", async () => {
    const rig = await startRig();
    rigs.push(rig);
    const pool = getPgPool();

    const roomA = await createRoom(rig.baseUrl, "Leave Auth Room A");
    createdRoomIds.push(roomA.roomId);
    const roomB = await createRoom(rig.baseUrl, "Cross Room B");
    createdRoomIds.push(roomB.roomId);

    const t1 = await joinRoom(rig.baseUrl, roomA.shortCode!, "Car 1");
    const t2 = await joinRoom(rig.baseUrl, roomA.shortCode!, "Car 2");

    // 1. Creator self-delete rejected with 403
    const creatorSelfDel = await fetch(
      `${rig.baseUrl}/api/v1/trips/${roomA.roomId}/participants/${roomA.participantId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${roomA.sessionToken}` },
      }
    );
    expect(creatorSelfDel.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await creatorSelfDel.json()).error.code).toBe("FORBIDDEN");

    // 2. Non-creator removing another participant -> 403
    const t1RemovesT2 = await fetch(
      `${rig.baseUrl}/api/v1/trips/${roomA.roomId}/participants/${t2.participantId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${t1.sessionToken}` },
      }
    );
    expect(t1RemovesT2.status).toBe(403);

    // 3. Cross-room removal attempt -> 403
    const crossRemove = await fetch(
      `${rig.baseUrl}/api/v1/trips/${roomB.roomId}/participants/${roomB.participantId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${roomA.sessionToken}` },
      }
    );
    expect(crossRemove.status).toBe(403);

    // 4. Connect creator & t1, store live_location for t1, then t1 leaves self
    const creatorSocket = await rig.connectAndHydrate(roomA.sessionToken, roomA.roomId);
    const t1Socket = await rig.connectAndHydrate(t1.sessionToken, roomA.roomId);

    const locPromise = waitForEvent<unknown>(creatorSocket, ServerToClientEvents.TRIP_LOCATION);
    t1Socket.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.52,
      lng: 74.35,
      accuracyM: 12,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    await locPromise;

    const clearedPromise = waitForEvent<unknown>(
      creatorSocket,
      ServerToClientEvents.LOCATION_CLEARED
    );
    const leftStatusPromise = waitForEvent<unknown>(
      creatorSocket,
      ServerToClientEvents.PARTICIPANT_STATUS
    );
    const t1DiscPromise = waitForEvent<string>(t1Socket, "disconnect");

    const leaveRes = await fetch(
      `${rig.baseUrl}/api/v1/trips/${roomA.roomId}/participants/${t1.participantId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${t1.sessionToken}` },
      }
    );
    expect(leaveRes.status).toBe(200);
    const leaveBody = RemoveParticipantResponseSchema.parse(await leaveRes.json());
    expect(leaveBody.action).toBe("LEFT");
    expect(leaveBody.rotatedInvite).toBeNull();

    expect(LocationClearedEventSchema.parse(await clearedPromise).participantId).toBe(
      t1.participantId
    );
    const leftEv = ParticipantStatusEventSchema.parse(await leftStatusPromise);
    expect(leftEv.participantId).toBe(t1.participantId);
    expect(leftEv.membership).toBe("LEFT");
    expect(leftEv.isOnline).toBe(false);
    await t1DiscPromise;

    const locRows = await pool.query(
      "SELECT 1 FROM live_locations WHERE participant_id = $1::uuid",
      [t1.participantId]
    );
    expect(locRows.rows).toHaveLength(0);

    // Subsequent GET /state with left participant's JWT returns 403 PARTICIPANT_REMOVED
    const afterLeaveState = await fetch(`${rig.baseUrl}/api/v1/trips/${roomA.roomId}/state`, {
      headers: { Authorization: `Bearer ${t1.sessionToken}` },
    });
    expect(afterLeaveState.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await afterLeaveState.json()).error.code).toBe(
      "PARTICIPANT_REMOVED"
    );
  });

  it("rotates general invite + short_code on creator removal, disconnects removed member, blocks rejoin with old credentials, and supports manual POST /invitations rotation", async () => {
    const rig = await startRig();
    rigs.push(rig);
    const pool = getPgPool();
    const prisma = getPrismaClient();

    const room = await createRoom(rig.baseUrl, "Rotation Convoy");
    createdRoomIds.push(room.roomId);
    const oldShortCode = room.shortCode!;
    const oldInviteToken = extractToken(room.inviteUrl!);

    const member = await joinRoom(rig.baseUrl, oldShortCode, "Unwanted Member");
    const creatorSocket = await rig.connectAndHydrate(room.sessionToken, room.roomId);
    const memberSocket = await rig.connectAndHydrate(member.sessionToken, room.roomId);

    const locPromise = waitForEvent<unknown>(creatorSocket, ServerToClientEvents.TRIP_LOCATION);
    memberSocket.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.51,
      lng: 74.34,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    await locPromise;

    // 1. Creator removes member -> deletes location, rotates invite & shortCode, notifies & disconnects member
    const clearedPromise = waitForEvent<unknown>(
      creatorSocket,
      ServerToClientEvents.LOCATION_CLEARED
    );
    const removedErrPromise = waitForEvent<unknown>(memberSocket, ServerToClientEvents.ERROR);
    const memberDiscPromise = waitForEvent<string>(memberSocket, "disconnect");

    const removeRes = await fetch(
      `${rig.baseUrl}/api/v1/trips/${room.roomId}/participants/${member.participantId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${room.sessionToken}` },
      }
    );
    expect(removeRes.status).toBe(200);
    const removeBody = RemoveParticipantResponseSchema.parse(await removeRes.json());
    expect(removeBody.action).toBe("REMOVED");
    expect(removeBody.rotatedInvite).not.toBeNull();

    const rotatedShortCode = removeBody.rotatedInvite!.shortCode!;
    const rotatedToken = extractToken(removeBody.rotatedInvite!.inviteUrl);
    expect(rotatedShortCode).not.toBe(oldShortCode);
    expect(rotatedToken).not.toBe(oldInviteToken);

    expect(LocationClearedEventSchema.parse(await clearedPromise).participantId).toBe(
      member.participantId
    );
    expect(TripErrorPayloadSchema.parse(await removedErrPromise).code).toBe("PARTICIPANT_REMOVED");
    await memberDiscPromise;

    const remainingLocs = await pool.query(
      "SELECT 1 FROM live_locations WHERE participant_id = $1::uuid",
      [member.participantId]
    );
    expect(remainingLocs.rows).toHaveLength(0);

    // 2. Removed member CANNOT rejoin with old inviteToken (401) or old shortCode (404)
    const rejoinOldToken = await fetch(`${rig.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: oldInviteToken, displayName: "Sneak Back" }),
    });
    expect(rejoinOldToken.status).toBe(401);
    expect(ErrorEnvelopeSchema.parse(await rejoinOldToken.json()).error.code).toBe(
      "INVITE_INVALID"
    );

    const rejoinOldCode = await fetch(`${rig.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shortCode: oldShortCode, displayName: "Sneak Back Code" }),
    });
    expect(rejoinOldCode.status).toBe(404);

    // 3. New invite works for a fresh member
    const freshJoin = await fetch(`${rig.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: rotatedToken, displayName: "Trusted Car" }),
    });
    expect(freshJoin.status).toBe(200);
    const trusted = JoinTripResponseSchema.parse(await freshJoin.json());

    // 4. Non-creator cannot call POST /invitations (403)
    const nonCreatorInvite = await fetch(`${rig.baseUrl}/api/v1/trips/${room.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${trusted.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "GENERAL_JOIN", rotate: true }),
    });
    expect(nonCreatorInvite.status).toBe(403);

    // 5. Creator manual POST /invitations with rotate: true revokes rotatedToken & returns working new invite
    const manualRotateRes = await fetch(`${rig.baseUrl}/api/v1/trips/${room.roomId}/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${room.sessionToken}`,
      },
      body: JSON.stringify({ purpose: "GENERAL_JOIN", rotate: true }),
    });
    expect(manualRotateRes.status).toBe(201);
    const manualRotated = CreateInviteResponseSchema.parse(await manualRotateRes.json());
    const manualToken = extractToken(manualRotated.inviteUrl);
    expect(manualToken).not.toBe(rotatedToken);
    expect(manualRotated.shortCode).not.toBe(rotatedShortCode);

    // Confirm DB stores ONLY HMAC digest for the newly created invite
    const dbInvite = await prisma.tripInvite.findUniqueOrThrow({
      where: { id: manualRotated.inviteId },
    });
    expect(dbInvite.tokenDigest).toBe(
      computeInviteTokenDigest(manualToken, rig.config.env.inviteHmacSecret)
    );

    // Previous token is now revoked (401), new token succeeds (200)
    const revokedOld = await fetch(`${rig.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: rotatedToken, displayName: "Old Link User" }),
    });
    expect(revokedOld.status).toBe(401);

    const newJoin = await fetch(`${rig.baseUrl}/api/v1/trips/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteToken: manualToken, displayName: "New Link User" }),
    });
    expect(newJoin.status).toBe(200);
  });
});
