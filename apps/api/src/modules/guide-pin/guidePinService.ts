import {
  GuidePinCreatePayloadSchema,
  GuidePinExpirePayloadSchema,
  GuideWaypointDtoSchema,
  type ErrorCodeSchema,
  type GuideWaypointDto,
  type ParticipantRole,
} from "@rastalive/contracts";
import type { z } from "zod";
import type { AppConfig } from "../../config";
import type { PrismaClient } from "../../generated/prisma/client";

type ErrorCode = z.infer<typeof ErrorCodeSchema>;

const ALLOWED_GUIDEPIN_ROLES = new Set<ParticipantRole>(["CREATOR", "GUIDE"]);
const ACTIVE_ROOM_STATUSES = new Set<string>(["CREATED", "ACTIVE", "ALERTED"]);
const RATE_LIMIT_WINDOW_MS = 60_000;

export interface GuidePinActor {
  participantId: string;
  roomId: string;
  role: ParticipantRole;
}

export type CreateGuidePinResult =
  | {
      ok: true;
      duplicate: boolean;
      pin: GuideWaypointDto;
      roomStateVersion: number;
      serverTimestamp: string;
    }
  | {
      ok: false;
      code: ErrorCode;
      message: string;
    };

export type ExpireGuidePinResult =
  | {
      ok: true;
      pinId: string;
      roomId: string;
      roomStateVersion: number;
      serverTimestamp: string;
    }
  | {
      ok: false;
      code: ErrorCode;
      message: string;
    };

export interface GuidePinServiceDeps {
  getPrisma: () => PrismaClient;
  config: AppConfig;
}

interface LockedRoomRow {
  mode: string;
  status: string;
  expires_at: Date;
  version: number;
}

interface LockedParticipantRow {
  status: string;
  role: string;
}

interface LockedGuardJoinRow {
  room_mode: string;
  room_status: string;
  room_expires_at: Date;
  room_version: number;
  participant_status: string;
  participant_role: string;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string };
  return e.code === "P2002" || e.code === "23505";
}

function toPinDto(row: {
  id: string;
  roomId: string;
  createdById: string;
  label: string;
  lat: number;
  lng: number;
  active: boolean;
  createdAt: Date;
  expiresAt: Date;
}): GuideWaypointDto {
  return GuideWaypointDtoSchema.parse({
    id: row.id,
    roomId: row.roomId,
    createdById: row.createdById,
    label: row.label,
    lat: row.lat,
    lng: row.lng,
    active: row.active,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  });
}

export class GuidePinService {
  private readonly getPrisma: () => PrismaClient;
  private readonly maxActivePins: number;
  private readonly pinTtlMinutes: number;
  private readonly maxPerMinute: number;
  private readonly rateTimestamps = new Map<string, number[]>();

  constructor(deps: GuidePinServiceDeps) {
    this.getPrisma = deps.getPrisma;
    this.maxActivePins = deps.config.tripPolicy.room.max_active_guide_pins_per_room;
    this.pinTtlMinutes = deps.config.tripPolicy.room.guide_pin_ttl_minutes;
    this.maxPerMinute = deps.config.tripPolicy.rate_limits.guide_pin_create_per_guide_per_minute;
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
   * Durable persist-before-ack Guide Pin creation with UUID idempotency deduplication,
   * FOR UPDATE room lock (serializing against concurrent pin creates & purgeRoom),
   * and atomic enforcement of max 3 active pins per GUIDE_ME room.
   */
  public async createGuidePin(
    actor: GuidePinActor,
    rawPayload: unknown
  ): Promise<CreateGuidePinResult> {
    if (!ALLOWED_GUIDEPIN_ROLES.has(actor.role)) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Only the Guide or trip creator in a GUIDE_ME room can drop Guide pins.",
      };
    }

    const parsed = GuidePinCreatePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "Invalid Guide pin payload (label must be 1–40 characters with valid coordinates).",
      };
    }

    const payload = parsed.data;
    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const prisma = this.getPrisma();

    return prisma.$transaction(
      async (tx): Promise<CreateGuidePinResult> => {
        // Lock room FOR UPDATE to serialize concurrent creates (max-3 cap) AND purgeRoom().
        const lockedRooms = await tx.$queryRaw<LockedRoomRow[]>`
          SELECT mode::text AS mode, status::text AS status, expires_at, version
          FROM trip_rooms
          WHERE id = ${actor.roomId}::uuid
          FOR UPDATE
        `;
        const room = lockedRooms[0];
        if (!room) {
          return {
            ok: false,
            code: "TRIP_NOT_FOUND",
            message: "Trip room not found.",
          };
        }

        if (!ACTIVE_ROOM_STATUSES.has(room.status) || room.expires_at.getTime() <= nowMs) {
          return {
            ok: false,
            code: "TRIP_ENDED",
            message: "This trip room has ended or expired.",
          };
        }

        if (room.mode !== "GUIDE_ME") {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Guide pins are only supported in GUIDE_ME rooms.",
          };
        }

        // Lock participant row FOR SHARE to serialize against concurrent removal/leave.
        const lockedMembers = await tx.$queryRaw<LockedParticipantRow[]>`
          SELECT status::text AS status, role::text AS role
          FROM trip_participants
          WHERE id = ${actor.participantId}::uuid
            AND room_id = ${actor.roomId}::uuid
          FOR SHARE
        `;
        const member = lockedMembers[0];
        if (!member) {
          return {
            ok: false,
            code: "UNAUTHORIZED",
            message: "Participant session not found in this room.",
          };
        }

        if (member.status !== "JOINED") {
          return {
            ok: false,
            code: "PARTICIPANT_REMOVED",
            message: "Participant is no longer active in this room.",
          };
        }

        if (!ALLOWED_GUIDEPIN_ROLES.has(member.role as ParticipantRole)) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Only the Guide or trip creator in a GUIDE_ME room can drop Guide pins.",
          };
        }

        // Idempotent deduplication check BEFORE charging rate limit or enforcing pin cap.
        const existing = await tx.guideWaypoint.findUnique({
          where: {
            createdById_idempotencyKey: {
              createdById: actor.participantId,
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
          return {
            ok: true,
            duplicate: true,
            pin: toPinDto(existing),
            roomStateVersion: room.version,
            serverTimestamp: nowIso,
          };
        }

        // Charge sliding-window rate limit only for genuinely new Guide pin attempts.
        if (!this.checkAndRecordRateLimit(actor.participantId, nowMs)) {
          return {
            ok: false,
            code: "RATE_LIMITED",
            message: "Too many Guide pins created. Please wait briefly before dropping another.",
          };
        }

        // Atomic active-pin cap check (strictly <= 3 unexpired active pins per room).
        const activePinCount = await tx.guideWaypoint.count({
          where: {
            roomId: actor.roomId,
            active: true,
            expiresAt: { gt: now },
          },
        });

        if (activePinCount >= this.maxActivePins) {
          return {
            ok: false,
            code: "PIN_LIMIT_REACHED",
            message: `Maximum ${this.maxActivePins} active Guide pins reached. Clear an existing pin first.`,
          };
        }

        const expiresAt = new Date(nowMs + this.pinTtlMinutes * 60 * 1000);

        let created;
        try {
          created = await tx.guideWaypoint.create({
            data: {
              roomId: actor.roomId,
              createdById: actor.participantId,
              idempotencyKey: payload.idempotencyKey,
              label: payload.label,
              lat: payload.lat,
              lng: payload.lng,
              active: true,
              expiresAt,
            },
          });
        } catch (err) {
          if (isUniqueConstraintError(err)) {
            const raced = await tx.guideWaypoint.findUnique({
              where: {
                createdById_idempotencyKey: {
                  createdById: actor.participantId,
                  idempotencyKey: payload.idempotencyKey,
                },
              },
            });
            if (raced && raced.roomId === actor.roomId) {
              return {
                ok: true,
                duplicate: true,
                pin: toPinDto(raced),
                roomStateVersion: room.version,
                serverTimestamp: nowIso,
              };
            }
          }
          throw err;
        }

        const nextVersion = room.version + 1;
        await tx.tripRoom.update({
          where: { id: actor.roomId },
          data: { version: nextVersion },
        });

        return {
          ok: true,
          duplicate: false,
          pin: toPinDto(created),
          roomStateVersion: nextVersion,
          serverTimestamp: nowIso,
        };
      },
      { timeout: 15_000 }
    );
  }

  /**
   * Expires/clears an active Guide pin in PostgreSQL (Guide or GUIDE_ME Creator only;
   * cross-room pinId returns FORBIDDEN).
   */
  public async expireGuidePin(
    actor: GuidePinActor,
    rawPayload: unknown
  ): Promise<ExpireGuidePinResult> {
    if (!ALLOWED_GUIDEPIN_ROLES.has(actor.role)) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Only the Guide or trip creator can clear Guide pins.",
      };
    }

    const parsed = GuidePinExpirePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "Invalid Guide pin expire payload.",
      };
    }

    const { pinId } = parsed.data;
    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const prisma = this.getPrisma();

    return prisma.$transaction(
      async (tx): Promise<ExpireGuidePinResult> => {
        const locked = await tx.$queryRaw<LockedGuardJoinRow[]>`
          SELECT
            r.mode::text AS room_mode,
            r.status::text AS room_status,
            r.expires_at AS room_expires_at,
            r.version AS room_version,
            p.status::text AS participant_status,
            p.role::text AS participant_role
          FROM trip_rooms r
          JOIN trip_participants p
            ON p.room_id = r.id
          WHERE r.id = ${actor.roomId}::uuid
            AND p.id = ${actor.participantId}::uuid
          FOR SHARE OF r, p
        `;

        const guard = locked[0];
        if (!guard) {
          return {
            ok: false,
            code: "UNAUTHORIZED",
            message: "Participant session not found in this room.",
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

        if (guard.room_mode !== "GUIDE_ME") {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Guide pins are only supported in GUIDE_ME rooms.",
          };
        }

        if (guard.participant_status !== "JOINED") {
          return {
            ok: false,
            code: "PARTICIPANT_REMOVED",
            message: "Participant is no longer active in this room.",
          };
        }

        if (!ALLOWED_GUIDEPIN_ROLES.has(guard.participant_role as ParticipantRole)) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Only the Guide or trip creator can clear Guide pins.",
          };
        }

        const pin = await tx.guideWaypoint.findUnique({
          where: { id: pinId },
          select: { id: true, roomId: true, active: true },
        });

        // Object-level isolation: pinId from another room or missing returns FORBIDDEN.
        if (!pin || pin.roomId !== actor.roomId) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Guide pin does not belong to this room.",
          };
        }

        if (pin.active) {
          await tx.guideWaypoint.update({
            where: { id: pin.id },
            data: { active: false },
          });
        }

        const nextVersion = guard.room_version + 1;
        await tx.tripRoom.update({
          where: { id: actor.roomId },
          data: { version: nextVersion },
        });

        return {
          ok: true,
          pinId: pin.id,
          roomId: actor.roomId,
          roomStateVersion: nextVersion,
          serverTimestamp: nowIso,
        };
      },
      { timeout: 15_000 }
    );
  }
}
