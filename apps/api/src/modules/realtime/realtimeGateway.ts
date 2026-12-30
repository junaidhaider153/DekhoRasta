/**
 * Authenticated Socket.IO Realtime Gateway (T1.3).
 *
 * Security & Delivery Invariants:
 * - Handshake verifies HS256 participant JWT (`aud: "rastalive:participant"`) and active DB
 *   membership (`JOINED`) + unexpired active room BEFORE joining `room:<id>` and `participant:<id>`.
 * - maxHttpBufferSize = 10 KB; connectionStateRecovery disabled (ADR-022); CORS locked to CORS_ORIGIN.
 * - GPS updates use latest-value guarded PostGIS UPSERT (`FOR SHARE OF r, p`), never replayed on reconnect.
 * - Zero logging of lat, lng, JWTs, or invite tokens.
 */
import crypto from "node:crypto";
import type http from "node:http";
import { Server, type Socket } from "socket.io";
import {
  ClientToServerEvents,
  ServerToClientEvents,
  TripResyncPayloadSchema,
  type ClientToServerEventMap,
  type ParticipantRole,
  type ServerToClientEventMap,
} from "@rastalive/contracts";
import type { AppConfig } from "../../config";
import type { PrismaClient, VehicleType } from "../../generated/prisma/client";
import { logger } from "../../lib/logger";
import { FlareService } from "../flare/flareService";
import { GuardianAnomalyService } from "../guardian/guardianAnomalyService";
import {
  PushNotificationService,
  type PushDeliveryAdapter,
} from "../guardian/pushDeliveryService";
import { GuidePinService } from "../guide-pin/guidePinService";
import {
  LocationService,
  type LocationActor,
  type LocationStopResult,
  type LocationUpdateResult,
} from "../location/locationService";
import { verifyParticipantJwt } from "../participant/sessionJwt";
import type {
  ParticipantRemovedNotificationPayload,
  PurgeNotificationPayload,
  PurgeRoomNotifier,
  SafetyAlertNotificationPayload,
} from "../trip-room/purgeRoom";
import { TripRoomService } from "../trip-room/tripRoomService";

const MAX_HTTP_BUFFER_SIZE_BYTES = 10_000;
const CONTROL_EVENTS_PER_10S = 10;
const ACTIVE_ROOM_STATUSES = new Set<string>(["CREATED", "ACTIVE", "ALERTED"]);

export interface RealtimeSocketData {
  participantId: string;
  roomId: string;
  role: ParticipantRole;
  displayName: string;
  vehicleType: VehicleType;
}

export interface AttachRealtimeGatewayOptions {
  config: AppConfig;
  getPrisma: () => PrismaClient;
  pushAdapter?: PushDeliveryAdapter;
}

export interface RealtimeGatewayHandle extends PurgeRoomNotifier {
  io: Server<
    ClientToServerEventMap,
    ServerToClientEventMap,
    Record<string, never>,
    RealtimeSocketData
  >;
  locationService: LocationService;
  flareService: FlareService;
  guidePinService: GuidePinService;
  guardianAnomalyService: GuardianAnomalyService;
  pushNotificationService: PushNotificationService;
  notifySafetyAlert(payload: SafetyAlertNotificationPayload): void;
  onTripRouteUpdated(roomId: string): void;
  ingestLocationUpdate(actor: LocationActor, rawPayload: unknown): Promise<LocationUpdateResult>;
  ingestLocationStop(actor: LocationActor): Promise<LocationStopResult>;
  close(): Promise<void>;
}

export function roomChannel(roomId: string): string {
  return `room:${roomId}`;
}

export function participantChannel(participantId: string): string {
  return `participant:${participantId}`;
}

export function attachRealtimeGateway(
  httpServer: http.Server,
  options: AttachRealtimeGatewayOptions
): RealtimeGatewayHandle {
  const { config, getPrisma, pushAdapter } = options;
  const tripRoomService = new TripRoomService({ config, getPrisma });
  const locationService = new LocationService({ config, getPrisma });
  const flareService = new FlareService({ config, getPrisma });
  const guidePinService = new GuidePinService({ config, getPrisma });
  const guardianAnomalyService = new GuardianAnomalyService({ config, getPrisma });
  const pushNotificationService = new PushNotificationService({
    config,
    getPrisma,
    adapter: pushAdapter,
  });

  const io = new Server<
    ClientToServerEventMap,
    ServerToClientEventMap,
    Record<string, never>,
    RealtimeSocketData
  >(httpServer, {
    cors: {
      origin: [config.env.corsOrigin],
      credentials: false,
    },
    maxHttpBufferSize: MAX_HTTP_BUFFER_SIZE_BYTES,
    // connectionStateRecovery intentionally omitted/disabled (ADR-022: never replay stale GPS).
  });

  const notifySafetyAlert = (payload: SafetyAlertNotificationPayload): void => {
    io.to(roomChannel(payload.roomId)).emit(ServerToClientEvents.SAFETY_ALERT, {
      eventId: crypto.randomUUID(),
      roomId: payload.roomId,
      roomStateVersion: payload.roomStateVersion,
      serverTimestamp: payload.serverTimestamp,
      alert: payload.alert,
    });
  };

  const onTripRouteUpdated = (roomId: string): void => {
    guardianAnomalyService.clearRoomOffRouteTimers(roomId);
  };

  /**
   * Shared location ingest pipeline used by BOTH Socket.IO `location:update` and headless
   * HTTP `POST /api/v1/trips/:id/location` so PostGIS UPSERT, accuracy gating, rate limits,
   * Socket.IO fan-out, and SAFE_TRIP anomaly evaluation are 100% identical.
   */
  const runLocationUpdate = async (
    actor: LocationActor,
    rawPayload: unknown,
    sourceSocket?: Socket<
      ClientToServerEventMap,
      ServerToClientEventMap,
      Record<string, never>,
      RealtimeSocketData
    >
  ): Promise<LocationUpdateResult> => {
    const result = await locationService.handleLocationUpdate(actor, rawPayload);
    if (!result.ok) {
      return result;
    }

    const roomCh = roomChannel(actor.roomId);
    const emitter = sourceSocket ? sourceSocket.to(roomCh) : io.to(roomCh);
    emitter.emit(ServerToClientEvents.TRIP_LOCATION, {
      eventId: crypto.randomUUID(),
      roomId: actor.roomId,
      roomStateVersion: result.roomStateVersion,
      serverTimestamp: result.serverTimestamp,
      location: result.location,
    });

    // Evaluate SAFE_TRIP advisory anomalies asynchronously so live GPS delivery is never blocked.
    void guardianAnomalyService
      .evaluateAfterLocationUpdate({
        roomId: actor.roomId,
        participantId: actor.participantId,
        location: result.location,
        rawAccuracyM: result.rawAccuracyM,
        heartbeatOnly: result.heartbeatOnly,
      })
      .catch((err: unknown) => {
        logger.warn(
          {
            event: "guardian_anomaly_eval_error",
            errorName: err instanceof Error ? err.name : "UnknownError",
          },
          "Guardian anomaly evaluation failed"
        );
      });

    return result;
  };

  const runLocationStop = async (
    actor: LocationActor,
    sourceSocket?: Socket<
      ClientToServerEventMap,
      ServerToClientEventMap,
      Record<string, never>,
      RealtimeSocketData
    >
  ): Promise<LocationStopResult> => {
    const result = await locationService.handleLocationStop(actor);
    if (!result.ok) {
      return result;
    }

    guardianAnomalyService.clearParticipantMemory(actor.participantId);

    const roomCh = roomChannel(actor.roomId);
    const emitter = sourceSocket ? sourceSocket.to(roomCh) : io.to(roomCh);
    emitter.emit(ServerToClientEvents.LOCATION_CLEARED, {
      eventId: crypto.randomUUID(),
      roomId: actor.roomId,
      roomStateVersion: result.roomStateVersion,
      serverTimestamp: result.serverTimestamp,
      participantId: actor.participantId,
    });

    return result;
  };

  const ingestLocationUpdate = (
    actor: LocationActor,
    rawPayload: unknown
  ): Promise<LocationUpdateResult> => runLocationUpdate(actor, rawPayload);

  const ingestLocationStop = (actor: LocationActor): Promise<LocationStopResult> =>
    runLocationStop(actor);

  guardianAnomalyService.setNotifier({
    notifySafetyAlert: (emitted) => {
      notifySafetyAlert(emitted);
      if (emitted.alert.status === "OPEN") {
        void pushNotificationService.deliverGuardianAlert(emitted).catch((err: unknown) => {
          logger.warn(
            {
              event: "guardian_push_dispatch_error",
              roomId: emitted.roomId,
              errorName: err instanceof Error ? err.name : "UnknownError",
            },
            "Failed to dispatch guardian push alert"
          );
        });
      }
    },
  });

  // Track active socket IDs per participant so multi-tab presence stays accurate.
  const socketsByParticipant = new Map<string, Set<string>>();

  const emitTripState = async (
    socket: Socket<
      ClientToServerEventMap,
      ServerToClientEventMap,
      Record<string, never>,
      RealtimeSocketData
    >
  ): Promise<void> => {
    const { roomId, participantId, role } = socket.data;
    const prisma = getPrisma();

    // Re-check active membership and unexpired room before sending authoritative state.
    const member = await prisma.tripParticipant.findFirst({
      where: { id: participantId, roomId },
      select: {
        status: true,
        role: true,
        room: { select: { status: true, expiresAt: true } },
      },
    });

    if (!member) {
      socket.emit(ServerToClientEvents.ERROR, {
        code: "UNAUTHORIZED",
        message: "Session participant not found.",
      });
      socket.disconnect(true);
      return;
    }

    if (member.status !== "JOINED") {
      socket.emit(ServerToClientEvents.ERROR, {
        code: "PARTICIPANT_REMOVED",
        message: "Participant is no longer active in this room.",
      });
      socket.disconnect(true);
      return;
    }

    if (
      !ACTIVE_ROOM_STATUSES.has(member.room.status) ||
      member.room.expiresAt.getTime() <= Date.now()
    ) {
      socket.emit(ServerToClientEvents.ERROR, {
        code: "TRIP_ENDED",
        message: "This trip room has ended or expired.",
      });
      socket.disconnect(true);
      return;
    }

    const snapshot = await tripRoomService.buildTripSnapshot(prisma, roomId, role);
    socket.emit(ServerToClientEvents.TRIP_STATE, {
      eventId: crypto.randomUUID(),
      roomId,
      roomStateVersion: snapshot.version,
      serverTimestamp: snapshot.serverTime,
      snapshot,
    });
  };

  const countOnlineViewers = async (roomId: string): Promise<number> => {
    const prisma = getPrisma();
    return prisma.tripParticipant.count({
      where: {
        roomId,
        status: "JOINED",
        isOnline: true,
        role: { in: ["VIEWER", "GUARDIAN"] },
      },
    });
  };

  // Authenticated Socket.IO handshake middleware.
  io.use(async (socket, next) => {
    try {
      const auth = socket.handshake.auth as Record<string, unknown> | undefined;
      const rawToken = typeof auth?.["token"] === "string" ? auth["token"].trim() : "";
      if (!rawToken) {
        next(new Error("UNAUTHORIZED"));
        return;
      }

      let claims;
      try {
        claims = await verifyParticipantJwt(rawToken, config.env.sessionJwtSecret);
      } catch {
        next(new Error("UNAUTHORIZED"));
        return;
      }

      // If client supplied auth.roomId, enforce strict cross-room check BEFORE DB lookup.
      if (auth?.["roomId"] !== undefined) {
        if (typeof auth["roomId"] !== "string" || auth["roomId"] !== claims.roomId) {
          next(new Error("FORBIDDEN"));
          return;
        }
      }

      const prisma = getPrisma();
      const participant = await prisma.tripParticipant.findFirst({
        where: {
          id: claims.participantId,
          roomId: claims.roomId,
        },
        select: {
          id: true,
          roomId: true,
          role: true,
          displayName: true,
          vehicleType: true,
          status: true,
          room: {
            select: {
              status: true,
              expiresAt: true,
            },
          },
        },
      });

      if (!participant) {
        next(new Error("UNAUTHORIZED"));
        return;
      }

      if (participant.status !== "JOINED") {
        next(new Error("PARTICIPANT_REMOVED"));
        return;
      }

      if (
        !ACTIVE_ROOM_STATUSES.has(participant.room.status) ||
        participant.room.expiresAt.getTime() <= Date.now()
      ) {
        next(new Error("TRIP_ENDED"));
        return;
      }

      socket.data = {
        participantId: participant.id,
        roomId: participant.roomId,
        role: participant.role,
        displayName: participant.displayName,
        vehicleType: participant.vehicleType,
      };
      next();
    } catch {
      next(new Error("INTERNAL_ERROR"));
    }
  });

  io.on("connection", (socket) => {
    const { participantId, roomId, role, displayName, vehicleType } = socket.data;

    // Shared budget for events that cost database work and have no limiter of their own.
    let controlEventTimes: number[] = [];
    const allowControlEvent = (): boolean => {
      const now = Date.now();
      controlEventTimes = controlEventTimes.filter((ts) => now - ts < 10_000);
      if (controlEventTimes.length >= CONTROL_EVENTS_PER_10S) {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "RATE_LIMITED",
          message: "Too many requests. Please wait a few seconds.",
        });
        return false;
      }
      controlEventTimes.push(now);
      return true;
    };
    const roomCh = roomChannel(roomId);
    const participantCh = participantChannel(participantId);

    void socket.join(roomCh);
    void socket.join(participantCh);

    let activeSet = socketsByParticipant.get(participantId);
    const wasOffline = !activeSet || activeSet.size === 0;
    if (!activeSet) {
      activeSet = new Set<string>();
      socketsByParticipant.set(participantId, activeSet);
    }
    activeSet.add(socket.id);

    // Update DB presence, emit authoritative trip:state to caller, and notify peers.
    void (async () => {
      try {
        const prisma = getPrisma();
        const now = new Date();
        const nowIso = now.toISOString();

        if (wasOffline) {
          await prisma.tripParticipant.updateMany({
            where: { id: participantId, roomId, status: "JOINED" },
            data: { isOnline: true, lastSeenAt: now },
          });
        }

        await emitTripState(socket);

        if (wasOffline) {
          const [roomRow, viewerCount] = await Promise.all([
            prisma.tripRoom.findUnique({ where: { id: roomId }, select: { version: true } }),
            countOnlineViewers(roomId),
          ]);
          if (roomRow) {
            socket.to(roomCh).emit(ServerToClientEvents.PARTICIPANT_STATUS, {
              eventId: crypto.randomUUID(),
              roomId,
              roomStateVersion: roomRow.version,
              serverTimestamp: nowIso,
              participantId,
              displayName,
              role,
              vehicleType,
              membership: "JOINED",
              isOnline: true,
              viewerCount,
              lastSeenAt: nowIso,
            });
          }
        }
      } catch {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "INTERNAL_ERROR",
          message: "Failed to load trip state.",
        });
      }
    })();

    socket.on(ClientToServerEvents.TRIP_JOIN, () => {
      if (!allowControlEvent()) return;
      void emitTripState(socket).catch(() => {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "INTERNAL_ERROR",
          message: "Failed to load trip state.",
        });
      });
    });

    socket.on(ClientToServerEvents.TRIP_RESYNC, (rawPayload?: unknown) => {
      if (!allowControlEvent()) return;
      const parsed = TripResyncPayloadSchema.safeParse(rawPayload ?? {});
      if (!parsed.success) {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "VALIDATION_ERROR",
          message: "Invalid trip:resync payload.",
        });
        return;
      }

      void emitTripState(socket).catch(() => {
        socket.emit(ServerToClientEvents.ERROR, {
          code: "INTERNAL_ERROR",
          message: "Failed to resync trip state.",
        });
      });
    });

    socket.on(ClientToServerEvents.LOCATION_UPDATE, (rawPayload: unknown) => {
      void (async () => {
        try {
          const result = await runLocationUpdate(
            { participantId, roomId, role },
            rawPayload,
            socket
          );
          if (!result.ok) {
            socket.emit(ServerToClientEvents.ERROR, {
              code: result.code,
              message: result.message,
            });
          }
        } catch {
          socket.emit(ServerToClientEvents.ERROR, {
            code: "INTERNAL_ERROR",
            message: "Unable to process location update.",
          });
        }
      })();
    });

    socket.on(ClientToServerEvents.LOCATION_STOP, () => {
      void (async () => {
        try {
          const result = await runLocationStop({ participantId, roomId, role }, socket);
          if (!result.ok) {
            socket.emit(ServerToClientEvents.ERROR, {
              code: result.code,
              message: result.message,
            });
          }
        } catch {
          socket.emit(ServerToClientEvents.ERROR, {
            code: "INTERNAL_ERROR",
            message: "Unable to clear location.",
          });
        }
      })();
    });

    socket.on(
      ClientToServerEvents.ROADFLARE_CREATE,
      (
        rawPayload: unknown,
        ack?: (res: { ok: boolean; flareId?: string; error?: string }) => void
      ) => {
        void (async () => {
          try {
            const result = await flareService.createFlare(
              { participantId, roomId, role },
              rawPayload
            );

            if (!result.ok) {
              socket.emit(ServerToClientEvents.ERROR, {
                code: result.code,
                message: result.message,
              });
              ack?.({ ok: false, error: result.code });
              return;
            }

            // Persist-before-ack: PostgreSQL COMMIT has already succeeded before ack or broadcast.
            ack?.({ ok: true, flareId: result.flare.id });

            if (!result.duplicate) {
              io.to(roomCh).emit(ServerToClientEvents.ROADFLARE_CREATED, {
                eventId: crypto.randomUUID(),
                roomId,
                roomStateVersion: result.roomStateVersion,
                serverTimestamp: result.serverTimestamp,
                flare: result.flare,
              });
            }
          } catch {
            socket.emit(ServerToClientEvents.ERROR, {
              code: "INTERNAL_ERROR",
              message: "Unable to create Road Flare.",
            });
            ack?.({ ok: false, error: "INTERNAL_ERROR" });
          }
        })();
      }
    );

    socket.on(ClientToServerEvents.ROADFLARE_RESOLVE, (rawPayload: unknown) => {
      if (!allowControlEvent()) return;
      void (async () => {
        try {
          const result = await flareService.resolveFlare(
            { participantId, roomId, role },
            rawPayload
          );

          if (!result.ok) {
            socket.emit(ServerToClientEvents.ERROR, {
              code: result.code,
              message: result.message,
            });
            return;
          }

          io.to(roomCh).emit(ServerToClientEvents.ROADFLARE_RESOLVED, {
            eventId: crypto.randomUUID(),
            roomId,
            roomStateVersion: result.roomStateVersion,
            serverTimestamp: result.serverTimestamp,
            flareId: result.flareId,
          });
        } catch {
          socket.emit(ServerToClientEvents.ERROR, {
            code: "INTERNAL_ERROR",
            message: "Unable to resolve Road Flare.",
          });
        }
      })();
    });

    socket.on(
      ClientToServerEvents.GUIDEPIN_CREATE,
      (
        rawPayload: unknown,
        ack?: (res: { ok: boolean; pinId?: string; error?: string }) => void
      ) => {
        void (async () => {
          try {
            const result = await guidePinService.createGuidePin(
              { participantId, roomId, role },
              rawPayload
            );

            if (!result.ok) {
              const maybeKey =
                rawPayload &&
                typeof rawPayload === "object" &&
                typeof (rawPayload as Record<string, unknown>)["idempotencyKey"] === "string"
                  ? ((rawPayload as Record<string, unknown>)["idempotencyKey"] as string)
                  : undefined;

              socket.emit(ServerToClientEvents.ERROR, {
                code: result.code,
                message: result.message,
                ...(maybeKey ? { idempotencyKey: maybeKey } : {}),
              });
              ack?.({ ok: false, error: result.code });
              return;
            }

            // Persist-before-ack: PostgreSQL COMMIT has already succeeded before ack or broadcast.
            ack?.({ ok: true, pinId: result.pin.id });

            if (!result.duplicate) {
              io.to(roomCh).emit(ServerToClientEvents.GUIDEPIN_CREATED, {
                eventId: crypto.randomUUID(),
                roomId,
                roomStateVersion: result.roomStateVersion,
                serverTimestamp: result.serverTimestamp,
                pin: result.pin,
              });
            }
          } catch {
            socket.emit(ServerToClientEvents.ERROR, {
              code: "INTERNAL_ERROR",
              message: "Unable to create Guide pin.",
            });
            ack?.({ ok: false, error: "INTERNAL_ERROR" });
          }
        })();
      }
    );

    socket.on(ClientToServerEvents.GUIDEPIN_EXPIRE, (rawPayload: unknown) => {
      if (!allowControlEvent()) return;
      void (async () => {
        try {
          const result = await guidePinService.expireGuidePin(
            { participantId, roomId, role },
            rawPayload
          );

          if (!result.ok) {
            socket.emit(ServerToClientEvents.ERROR, {
              code: result.code,
              message: result.message,
            });
            return;
          }

          io.to(roomCh).emit(ServerToClientEvents.GUIDEPIN_EXPIRED, {
            eventId: crypto.randomUUID(),
            roomId,
            roomStateVersion: result.roomStateVersion,
            serverTimestamp: result.serverTimestamp,
            pinId: result.pinId,
          });
        } catch {
          socket.emit(ServerToClientEvents.ERROR, {
            code: "INTERNAL_ERROR",
            message: "Unable to clear Guide pin.",
          });
        }
      })();
    });

    socket.on("disconnect", () => {
      const set = socketsByParticipant.get(participantId);
      if (set) {
        set.delete(socket.id);
        if (set.size > 0) {
          return; // Participant still has another active socket open.
        }
        socketsByParticipant.delete(participantId);
      }

      void (async () => {
        try {
          const prisma = getPrisma();
          const now = new Date();
          const nowIso = now.toISOString();

          const updated = await prisma.tripParticipant.findFirst({
            where: { id: participantId, roomId },
            select: {
              status: true,
              displayName: true,
              role: true,
              vehicleType: true,
              room: { select: { status: true, version: true } },
            },
          });
          if (!updated) return;

          await prisma.tripParticipant.updateMany({
            where: { id: participantId, roomId },
            data: { isOnline: false, lastSeenAt: now },
          });

          if (!ACTIVE_ROOM_STATUSES.has(updated.room.status)) return;

          const viewerCount = await countOnlineViewers(roomId);
          io.to(roomCh).emit(ServerToClientEvents.PARTICIPANT_STATUS, {
            eventId: crypto.randomUUID(),
            roomId,
            roomStateVersion: updated.room.version,
            serverTimestamp: nowIso,
            participantId,
            displayName: updated.displayName,
            role: updated.role,
            vehicleType: updated.vehicleType,
            membership: updated.status,
            isOnline: false,
            viewerCount,
            lastSeenAt: nowIso,
          });
        } catch {
          // Ignore teardown errors when room/participant was already purged.
        }
      })();
    });
  });

  const notifyRoomPurged = async (payload: PurgeNotificationPayload): Promise<void> => {
    const ch = roomChannel(payload.roomId);
    guardianAnomalyService.clearRoomMemory(payload.roomId);
    const roomSockets = await io.in(ch).fetchSockets();
    for (const sock of roomSockets) {
      locationService.clearParticipantMemory(sock.data.participantId);
      flareService.clearParticipantMemory(sock.data.participantId);
      guidePinService.clearParticipantMemory(sock.data.participantId);
      socketsByParticipant.delete(sock.data.participantId);
    }

    const terminalEvent =
      payload.reason === "KILLED"
        ? ServerToClientEvents.TRIP_KILLED
        : ServerToClientEvents.TRIP_ENDED;

    io.to(ch).emit(terminalEvent, {
      eventId: crypto.randomUUID(),
      roomId: payload.roomId,
      roomStateVersion: payload.roomStateVersion,
      serverTimestamp: payload.serverTimestamp,
      reason: payload.reason,
    });

    // Brief flush window so WebSocket frames deliver trip:killed / trip:ended before forced close.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    io.in(ch).disconnectSockets(true);
  };

  const notifyParticipantRemoved = async (
    payload: ParticipantRemovedNotificationPayload
  ): Promise<void> => {
    const roomCh = roomChannel(payload.roomId);
    const targetCh = participantChannel(payload.participantId);

    locationService.clearParticipantMemory(payload.participantId);
    flareService.clearParticipantMemory(payload.participantId);
    guidePinService.clearParticipantMemory(payload.participantId);
    guardianAnomalyService.clearParticipantMemory(payload.participantId);
    socketsByParticipant.delete(payload.participantId);

    const viewerCount = await countOnlineViewers(payload.roomId);

    io.to(roomCh).emit(ServerToClientEvents.LOCATION_CLEARED, {
      eventId: crypto.randomUUID(),
      roomId: payload.roomId,
      roomStateVersion: payload.roomStateVersion,
      serverTimestamp: payload.serverTimestamp,
      participantId: payload.participantId,
    });

    io.to(roomCh).emit(ServerToClientEvents.PARTICIPANT_STATUS, {
      eventId: crypto.randomUUID(),
      roomId: payload.roomId,
      roomStateVersion: payload.roomStateVersion,
      serverTimestamp: payload.serverTimestamp,
      participantId: payload.participantId,
      displayName: payload.displayName,
      role: payload.role,
      vehicleType: payload.vehicleType,
      membership: payload.action,
      isOnline: false,
      viewerCount,
      lastSeenAt: payload.serverTimestamp,
    });

    if (payload.action === "REMOVED") {
      io.to(targetCh).emit(ServerToClientEvents.ERROR, {
        code: "PARTICIPANT_REMOVED",
        message: "You were removed from this trip.",
      });
    }

    // Brief flush window so participant receives removal event before forced socket disconnect.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    io.in(targetCh).disconnectSockets(true);
  };

  return {
    io,
    locationService,
    flareService,
    guidePinService,
    guardianAnomalyService,
    pushNotificationService,
    notifyRoomPurged,
    notifyParticipantRemoved,
    notifySafetyAlert,
    onTripRouteUpdated,
    ingestLocationUpdate,
    ingestLocationStop,
    close: () =>
      new Promise<void>((resolve, reject) => {
        socketsByParticipant.clear();
        void io.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
