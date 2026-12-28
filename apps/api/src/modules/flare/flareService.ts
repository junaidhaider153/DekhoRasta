import {
  RoadFlareCreatePayloadSchema,
  RoadFlareDtoSchema,
  RoadFlareResolvePayloadSchema,
  type ErrorCodeSchema,
  type ParticipantRole,
  type RoadFlareDto,
} from "@rastalive/contracts";
import type { z } from "zod";
import type { AppConfig } from "../../config";
import type { PrismaClient } from "../../generated/prisma/client";

type ErrorCode = z.infer<typeof ErrorCodeSchema>;

const ALLOWED_FLARE_ROLES = new Set<ParticipantRole>(["CREATOR", "TRAVELER", "GUIDE"]);
const ACTIVE_ROOM_STATUSES = new Set<string>(["CREATED", "ACTIVE", "ALERTED"]);
const RATE_LIMIT_WINDOW_MS = 60_000;

export interface FlareActor {
  participantId: string;
  roomId: string;
  role: ParticipantRole;
}

export type CreateFlareResult =
  | {
      ok: true;
      duplicate: boolean;
      flare: RoadFlareDto;
      roomStateVersion: number;
      serverTimestamp: string;
    }
  | {
      ok: false;
      code: ErrorCode;
      message: string;
    };

export type ResolveFlareResult =
  | {
      ok: true;
      flareId: string;
      roomId: string;
      roomStateVersion: number;
      serverTimestamp: string;
    }
  | {
      ok: false;
      code: ErrorCode;
      message: string;
    };

export interface FlareServiceDeps {
  getPrisma: () => PrismaClient;
  config: AppConfig;
}

interface LockedFlareGuardRow {
  room_status: string;
  room_expires_at: Date;
  room_version: number;
  participant_status: string;
  participant_role: string;
  display_name: string;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string };
  return e.code === "P2002" || e.code === "23505";
}

export class FlareService {
  private readonly getPrisma: () => PrismaClient;
  private readonly defaultTtlMin: number;
  private readonly emergencyTtlMin: number;
  private readonly maxPerMinute: number;
  private readonly rateTimestamps = new Map<string, number[]>();

  constructor(deps: FlareServiceDeps) {
    this.getPrisma = deps.getPrisma;
    this.defaultTtlMin = deps.config.tripPolicy.room.flare_default_ttl_minutes;
    this.emergencyTtlMin = deps.config.tripPolicy.room.flare_emergency_ttl_minutes;
    this.maxPerMinute = deps.config.tripPolicy.rate_limits.flare_create_per_participant_per_minute;
  }

  public clearParticipantMemory(participantId: string): void {
    this.rateTimestamps.delete(participantId);
  }

  private checkAndRecordRateLimit(participantId: string, nowMs: number): boolean {
    const existing = this.rateTimestamps.get(participantId) ?? [];
    const recent = existing.filter((ts) => nowMs - ts < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= this.maxPerMinute) {
      this.rateTimestamps.set(participantId, recent);
      return false;
    }
    recent.push(nowMs);
    this.rateTimestamps.set(participantId, recent);
    return true;
  }

  /**
   * Durable persist-before-ack Road Flare creation with idempotent deduplication
   * and FOR SHARE OF r, p concurrency guard.
   */
  public async createFlare(actor: FlareActor, rawPayload: unknown): Promise<CreateFlareResult> {
    if (!ALLOWED_FLARE_ROLES.has(actor.role)) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Your role is not permitted to send Road Flares.",
      };
    }

    const parsed = RoadFlareCreatePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "Invalid Road Flare payload.",
      };
    }

    const payload = parsed.data;
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const nowIso = nowDate.toISOString();
    const prisma = this.getPrisma();

    const executeTx = () =>
      prisma.$transaction(
        async (tx): Promise<CreateFlareResult> => {
          const guardRows = await tx.$queryRaw<LockedFlareGuardRow[]>`
            SELECT
              r.status::text AS room_status,
              r.expires_at AS room_expires_at,
              r.version AS room_version,
              p.status::text AS participant_status,
              p.role::text AS participant_role,
              p.display_name AS display_name
            FROM trip_rooms r
            JOIN trip_participants p ON p.room_id = r.id
            WHERE r.id = ${actor.roomId}::uuid
              AND p.id = ${actor.participantId}::uuid
            FOR SHARE OF r, p
          `;

          const guard = guardRows[0];
          if (!guard) {
            return {
              ok: false,
              code: "UNAUTHORIZED",
              message: "Participant or room not found.",
            };
          }

          if (
            !ACTIVE_ROOM_STATUSES.has(guard.room_status) ||
            guard.room_expires_at.getTime() <= nowMs
          ) {
            return {
              ok: false,
              code: "TRIP_ENDED",
              message: "This trip room has ended or expired.",
            };
          }

          if (guard.participant_status !== "JOINED") {
            return {
              ok: false,
              code: "PARTICIPANT_REMOVED",
              message: "Participant is no longer active in this room.",
            };
          }

          if (!ALLOWED_FLARE_ROLES.has(guard.participant_role as ParticipantRole)) {
            return {
              ok: false,
              code: "FORBIDDEN",
              message: "Your role is not permitted to send Road Flares.",
            };
          }

          // Idempotency deduplication: return existing persisted flare cleanly without duplicating.
          const existing = await tx.roadFlare.findUnique({
            where: {
              participantId_idempotencyKey: {
                participantId: actor.participantId,
                idempotencyKey: payload.idempotencyKey,
              },
            },
          });

          if (existing) {
            if (existing.roomId !== actor.roomId) {
              return {
                ok: false,
                code: "FORBIDDEN",
                message: "Idempotency key belongs to another room.",
              };
            }
            const dto = RoadFlareDtoSchema.parse({
              id: existing.id,
              roomId: existing.roomId,
              participantId: existing.participantId,
              displayName: guard.display_name,
              flareType: existing.flareType,
              lat: existing.lat,
              lng: existing.lng,
              note: existing.note,
              status: existing.status,
              createdAt: existing.createdAt.toISOString(),
              expiresAt: existing.expiresAt.toISOString(),
            });
            return {
              ok: true,
              duplicate: true,
              flare: dto,
              roomStateVersion: guard.room_version,
              serverTimestamp: nowIso,
            };
          }

          // Enforce per-participant rate limit ONLY for genuinely new flares (retries never penalized).
          if (!this.checkAndRecordRateLimit(actor.participantId, nowMs)) {
            return {
              ok: false,
              code: "RATE_LIMITED",
              message: "Road Flare rate limit exceeded. Please wait before sending another.",
            };
          }

          const ttlMin =
            payload.flareType === "EMERGENCY" ? this.emergencyTtlMin : this.defaultTtlMin;
          const expiresAt = new Date(nowMs + ttlMin * 60 * 1000);

          const created = await tx.roadFlare.create({
            data: {
              roomId: actor.roomId,
              participantId: actor.participantId,
              idempotencyKey: payload.idempotencyKey,
              flareType: payload.flareType,
              lat: payload.lat,
              lng: payload.lng,
              note: payload.note ?? null,
              status: "ACTIVE",
              expiresAt,
            },
          });

          const dto = RoadFlareDtoSchema.parse({
            id: created.id,
            roomId: created.roomId,
            participantId: created.participantId,
            displayName: guard.display_name,
            flareType: created.flareType,
            lat: created.lat,
            lng: created.lng,
            note: created.note,
            status: created.status,
            createdAt: created.createdAt.toISOString(),
            expiresAt: created.expiresAt.toISOString(),
          });

          return {
            ok: true,
            duplicate: false,
            flare: dto,
            roomStateVersion: guard.room_version,
            serverTimestamp: nowIso,
          };
        },
        { timeout: 10_000 }
      );

    try {
      return await executeTx();
    } catch (err) {
      // Handle rare concurrent duplicate insert race cleanly by reading the committed row.
      if (isUniqueConstraintError(err)) {
        const existing = await prisma.roadFlare.findUnique({
          where: {
            participantId_idempotencyKey: {
              participantId: actor.participantId,
              idempotencyKey: payload.idempotencyKey,
            },
          },
          include: {
            participant: { select: { displayName: true } },
            room: { select: { version: true } },
          },
        });
        if (existing && existing.roomId === actor.roomId) {
          const dto = RoadFlareDtoSchema.parse({
            id: existing.id,
            roomId: existing.roomId,
            participantId: existing.participantId,
            displayName: existing.participant.displayName,
            flareType: existing.flareType,
            lat: existing.lat,
            lng: existing.lng,
            note: existing.note,
            status: existing.status,
            createdAt: existing.createdAt.toISOString(),
            expiresAt: existing.expiresAt.toISOString(),
          });
          return {
            ok: true,
            duplicate: true,
            flare: dto,
            roomStateVersion: existing.room.version,
            serverTimestamp: nowIso,
          };
        }
      }
      throw err;
    }
  }

  /**
   * Resolves an active flare. Allowed ONLY for the flare's sender or the room CREATOR,
   * and strictly scoped to the caller's own room (object-level isolation).
   */
  public async resolveFlare(actor: FlareActor, rawPayload: unknown): Promise<ResolveFlareResult> {
    const parsed = RoadFlareResolvePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "Invalid roadflare:resolve payload.",
      };
    }

    const { flareId } = parsed.data;
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const nowIso = nowDate.toISOString();
    const prisma = this.getPrisma();

    return prisma.$transaction(
      async (tx): Promise<ResolveFlareResult> => {
        const guardRows = await tx.$queryRaw<LockedFlareGuardRow[]>`
          SELECT
            r.status::text AS room_status,
            r.expires_at AS room_expires_at,
            r.version AS room_version,
            p.status::text AS participant_status,
            p.role::text AS participant_role,
            p.display_name AS display_name
          FROM trip_rooms r
          JOIN trip_participants p ON p.room_id = r.id
          WHERE r.id = ${actor.roomId}::uuid
            AND p.id = ${actor.participantId}::uuid
          FOR SHARE OF r, p
        `;

        const guard = guardRows[0];
        if (!guard) {
          return {
            ok: false,
            code: "UNAUTHORIZED",
            message: "Participant or room not found.",
          };
        }

        if (
          !ACTIVE_ROOM_STATUSES.has(guard.room_status) ||
          guard.room_expires_at.getTime() <= nowMs
        ) {
          return {
            ok: false,
            code: "TRIP_ENDED",
            message: "This trip room has ended or expired.",
          };
        }

        if (guard.participant_status !== "JOINED") {
          return {
            ok: false,
            code: "PARTICIPANT_REMOVED",
            message: "Participant is no longer active in this room.",
          };
        }

        const flare = await tx.roadFlare.findUnique({
          where: { id: flareId },
          select: { id: true, roomId: true, participantId: true, status: true },
        });

        // Object-level isolation: reject flares belonging to another room (or missing) with FORBIDDEN.
        if (!flare || flare.roomId !== actor.roomId) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Cannot resolve this Road Flare.",
          };
        }

        const isOwner = flare.participantId === actor.participantId;
        const isCreator = guard.participant_role === "CREATOR";
        if (!isOwner && !isCreator) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Only the flare sender or trip creator can resolve this flare.",
          };
        }

        if (flare.status !== "RESOLVED") {
          await tx.roadFlare.update({
            where: { id: flare.id },
            data: { status: "RESOLVED", resolvedAt: nowDate },
          });
        }

        return {
          ok: true,
          flareId: flare.id,
          roomId: actor.roomId,
          roomStateVersion: guard.room_version,
          serverTimestamp: nowIso,
        };
      },
      { timeout: 10_000 }
    );
  }
}
