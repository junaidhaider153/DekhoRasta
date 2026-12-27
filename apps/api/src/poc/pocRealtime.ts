/**
 * Phase 0 Geo-Sync PoC Socket.IO channel (in-memory only; guarded by POC_KEY).
 * Strictly isolated under `apps/api/src/poc/` for clean removal in T1.3.
 *
 * Security & Privacy Invariants:
 * - Timing-safe POC_KEY comparison (buffer length checked first; empty key rejected).
 * - Server-generated participantId; never trusts client identity fields.
 * - maxHttpBufferSize = 10 KB; connectionStateRecovery disabled (ADR-022).
 * - Latest-value semantics only; heartbeats/rejected-accuracy fixes preserve capturedAt (ADR-021).
 * - Zero logging of lat, lng, or POC_KEY.
 */
import crypto from "node:crypto";
import type http from "node:http";
import { Server, type Socket } from "socket.io";
import {
  ClientToServerEvents,
  LocationUpdatePayloadSchema,
  ServerToClientEvents,
  classifyAccuracy,
  type ClientToServerEventMap,
  type ParticipantDto,
  type ParticipantLocationDto,
  type ServerToClientEventMap,
  type TripSnapshot,
} from "@rastalive/contracts";

export const POC_ROOM_ID = "00000000-0000-4000-8000-000000000001";
const POC_CHANNEL = `poc:${POC_ROOM_ID}`;
const DEFAULT_MAX_PARTICIPANTS = 30;
const DEFAULT_RATE_LIMIT_MAX_PER_10S = 6;
const RATE_LIMIT_WINDOW_MS = 10_000;
const MAX_CLOCK_SKEW_MS = 30_000;
const MAX_DISPLAY_NAME_LENGTH = 40;
const MAX_HTTP_BUFFER_SIZE_BYTES = 10_000;

export interface AttachPocRealtimeOptions {
  corsOrigin: string;
  pocKey: string | undefined;
  maxParticipants?: number;
  rateLimitMaxPer10s?: number;
}

export interface PocRealtimeHandle {
  io: Server<ClientToServerEventMap, ServerToClientEventMap, Record<string, never>, PocSocketData>;
  getActiveParticipantCount(): number;
  getStoredLocationCount(): number;
  close(): Promise<void>;
}

interface PocSocketData {
  participantId: string;
  displayName: string;
}

interface ConnectedParticipant {
  id: string;
  socketId: string;
  displayName: string;
  lastSeenAt: string;
  lastSequence: number | null;
  updateTimestampsMs: number[];
}

export function isValidPocKey(provided: unknown, expected: string | undefined): boolean {
  if (typeof expected !== "string" || expected.trim().length === 0) {
    return false;
  }
  if (typeof provided !== "string" || provided.length === 0) {
    return false;
  }
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function sanitizeDisplayName(raw: unknown, participantId: string): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return `Driver-${participantId.slice(0, 6)}`;
}

export function attachPocRealtime(
  httpServer: http.Server,
  options: AttachPocRealtimeOptions
): PocRealtimeHandle {
  const maxParticipants = options.maxParticipants ?? DEFAULT_MAX_PARTICIPANTS;
  const rateLimitMaxPer10s = options.rateLimitMaxPer10s ?? DEFAULT_RATE_LIMIT_MAX_PER_10S;

  const io = new Server<
    ClientToServerEventMap,
    ServerToClientEventMap,
    Record<string, never>,
    PocSocketData
  >(httpServer, {
    cors: {
      origin: [options.corsOrigin],
      credentials: false,
    },
    maxHttpBufferSize: MAX_HTTP_BUFFER_SIZE_BYTES,
    // connectionStateRecovery intentionally disabled (ADR-022: never replay stale GPS).
  });

  const participants = new Map<string, ConnectedParticipant>();
  const liveLocations = new Map<string, ParticipantLocationDto>();
  let roomStateVersion = 1;

  const nextEnvelope = (nowIso: string) => ({
    eventId: crypto.randomUUID(),
    roomId: POC_ROOM_ID,
    roomStateVersion,
    serverTimestamp: nowIso,
  });

  const buildSnapshot = (nowIso: string): TripSnapshot => {
    const participantDtos: ParticipantDto[] = [];
    for (const p of participants.values()) {
      participantDtos.push({
        id: p.id,
        displayName: p.displayName,
        role: "TRAVELER",
        vehicleType: "CAR",
        vehicleInfo: null,
        isOnline: true,
        lastSeenAt: p.lastSeenAt,
        location: liveLocations.get(p.id) ?? null,
      });
    }

    return {
      roomId: POC_ROOM_ID,
      mode: "CONVOY",
      title: "Phase 0 Geo-Sync PoC",
      shortCode: null,
      status: "ACTIVE",
      version: roomStateVersion,
      destination: null,
      viewerCount: 0,
      participants: participantDtos,
      activeFlares: [],
      activeGuidePins: [],
      activeSafetyAlerts: [],
      expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
      serverTime: nowIso,
    };
  };

  const emitSnapshotToSocket = (
    socket: Socket<
      ClientToServerEventMap,
      ServerToClientEventMap,
      Record<string, never>,
      PocSocketData
    >
  ): void => {
    const nowIso = new Date().toISOString();
    socket.emit(ServerToClientEvents.TRIP_STATE, {
      ...nextEnvelope(nowIso),
      snapshot: buildSnapshot(nowIso),
    });
  };

  io.use((socket, next) => {
    const auth = socket.handshake.auth as Record<string, unknown> | undefined;
    if (!isValidPocKey(auth?.pocKey, options.pocKey)) {
      next(new Error("UNAUTHORIZED"));
      return;
    }

    if (participants.size >= maxParticipants) {
      next(new Error("ROOM_CAPACITY_REACHED"));
      return;
    }

    const participantId = crypto.randomUUID();
    const displayName = sanitizeDisplayName(auth?.displayName, participantId);
    socket.data = { participantId, displayName };
    next();
  });

  io.on("connection", (socket) => {
    const { participantId, displayName } = socket.data;

    // Defensive double-check against concurrent handshake bursts.
    if (participants.size >= maxParticipants) {
      socket.emit(ServerToClientEvents.ERROR, {
        code: "ROOM_CAPACITY_REACHED",
        message: "PoC room capacity reached.",
      });
      socket.disconnect(true);
      return;
    }

    const joinedAtIso = new Date().toISOString();
    const participantRecord: ConnectedParticipant = {
      id: participantId,
      socketId: socket.id,
      displayName,
      lastSeenAt: joinedAtIso,
      lastSequence: null,
      updateTimestampsMs: [],
    };
    participants.set(participantId, participantRecord);
    roomStateVersion += 1;

    void socket.join(POC_CHANNEL);
    emitSnapshotToSocket(socket);

    socket.to(POC_CHANNEL).emit(ServerToClientEvents.PARTICIPANT_STATUS, {
      ...nextEnvelope(joinedAtIso),
      participantId,
      displayName,
      role: "TRAVELER",
      vehicleType: "CAR",
      membership: "JOINED",
      isOnline: true,
      viewerCount: 0,
      lastSeenAt: joinedAtIso,
    });

    socket.on(ClientToServerEvents.TRIP_JOIN, () => {
      emitSnapshotToSocket(socket);
    });

    socket.on(ClientToServerEvents.TRIP_RESYNC, () => {
      emitSnapshotToSocket(socket);
    });

    socket.on(ClientToServerEvents.LOCATION_UPDATE, (rawPayload: unknown) => {
      const parsed = LocationUpdatePayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "VALIDATION_ERROR",
          message: "Invalid location update payload.",
        });
        return;
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const payload = parsed.data;

      // Sliding-window rate limit (default 6 updates per 10s per participant).
      const recent = participantRecord.updateTimestampsMs.filter(
        (ts) => nowMs - ts < RATE_LIMIT_WINDOW_MS
      );
      if (recent.length >= rateLimitMaxPer10s) {
        participantRecord.updateTimestampsMs = recent;
        socket.emit(ServerToClientEvents.ERROR, {
          code: "RATE_LIMITED",
          message: "Location update rate limit exceeded.",
        });
        return;
      }
      recent.push(nowMs);
      participantRecord.updateTimestampsMs = recent;

      // Reject future capturedAt exceeding allowed clock skew.
      const capturedMs = Date.parse(payload.capturedAt);
      if (Number.isNaN(capturedMs) || capturedMs > nowMs + MAX_CLOCK_SKEW_MS) {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "VALIDATION_ERROR",
          message: "capturedAt exceeds allowed future clock skew.",
        });
        return;
      }

      const prev = liveLocations.get(participantId);

      // Drop out-of-order or duplicate sequences so stale packets cannot overwrite newer fixes.
      if (participantRecord.lastSequence !== null && payload.sequence <= participantRecord.lastSequence) {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "VALIDATION_ERROR",
          message: "Out-of-order or duplicate location sequence.",
        });
        return;
      }

      // Reject heartbeatOnly before the participant has any valid stored fix.
      if (payload.heartbeatOnly && !prev) {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "VALIDATION_ERROR",
          message: "Heartbeat cannot be accepted before an initial valid location fix.",
        });
        return;
      }

      const accuracyTier = classifyAccuracy(payload.accuracyM, Boolean(prev));
      let nextLocation: ParticipantLocationDto;

      if (!prev) {
        if (accuracyTier === "REJECT") {
          socket.emit(ServerToClientEvents.ERROR, {
            code: "VALIDATION_ERROR",
            message: "Initial location fix accuracy exceeds maximum 500m threshold.",
          });
          return;
        }
        nextLocation = {
          participantId,
          lat: payload.lat,
          lng: payload.lng,
          accuracyM: payload.accuracyM,
          speedMps: payload.speedMps ?? null,
          headingDeg: payload.headingDeg ?? null,
          batteryPct: payload.batteryPct ?? null,
          sequence: payload.sequence,
          capturedAt: payload.capturedAt,
          receivedAt: nowIso,
        };
      } else if (payload.heartbeatOnly || accuracyTier === "REJECT") {
        // ADR-021: Keep prior reliable coordinates AND capturedAt; only refresh receivedAt & sequence.
        nextLocation = {
          ...prev,
          batteryPct: payload.batteryPct ?? prev.batteryPct,
          sequence: payload.sequence,
          receivedAt: nowIso,
        };
      } else {
        nextLocation = {
          participantId,
          lat: payload.lat,
          lng: payload.lng,
          accuracyM: payload.accuracyM,
          speedMps: payload.speedMps ?? null,
          headingDeg: payload.headingDeg ?? null,
          batteryPct: payload.batteryPct ?? null,
          sequence: payload.sequence,
          capturedAt: payload.capturedAt,
          receivedAt: nowIso,
        };
      }

      participantRecord.lastSeenAt = nowIso;
      participantRecord.lastSequence = nextLocation.sequence;
      liveLocations.set(participantId, nextLocation);

      socket.to(POC_CHANNEL).emit(ServerToClientEvents.TRIP_LOCATION, {
        ...nextEnvelope(nowIso),
        location: nextLocation,
      });
    });

    socket.on(ClientToServerEvents.LOCATION_STOP, () => {
      const nowIso = new Date().toISOString();
      participantRecord.lastSeenAt = nowIso;
      liveLocations.delete(participantId);
      roomStateVersion += 1;

      socket.to(POC_CHANNEL).emit(ServerToClientEvents.LOCATION_CLEARED, {
        ...nextEnvelope(nowIso),
        participantId,
      });
    });

    socket.on("disconnect", () => {
      const nowIso = new Date().toISOString();
      participants.delete(participantId);
      liveLocations.delete(participantId);
      roomStateVersion += 1;

      io.to(POC_CHANNEL).emit(ServerToClientEvents.LOCATION_CLEARED, {
        ...nextEnvelope(nowIso),
        participantId,
      });

      io.to(POC_CHANNEL).emit(ServerToClientEvents.PARTICIPANT_STATUS, {
        ...nextEnvelope(nowIso),
        participantId,
        displayName,
        role: "TRAVELER",
        vehicleType: "CAR",
        membership: "LEFT",
        isOnline: false,
        viewerCount: 0,
        lastSeenAt: nowIso,
      });
    });
  });

  return {
    io,
    getActiveParticipantCount: () => participants.size,
    getStoredLocationCount: () => liveLocations.size,
    close: () =>
      new Promise<void>((resolve, reject) => {
        participants.clear();
        liveLocations.clear();
        void io.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
