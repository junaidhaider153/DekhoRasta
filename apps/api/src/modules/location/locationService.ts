import {
  LocationUpdatePayloadSchema,
  classifyAccuracy,
  type ErrorCodeSchema,
  type ParticipantLocationDto,
  type ParticipantRole,
} from "@rastalive/contracts";
import type { z } from "zod";
import type { AppConfig } from "../../config";
import type { PrismaClient } from "../../generated/prisma/client";

type ErrorCode = z.infer<typeof ErrorCodeSchema>;

const ALLOWED_LOCATION_ROLES = new Set<ParticipantRole>(["CREATOR", "TRAVELER"]);
const ACTIVE_ROOM_STATUSES = new Set<string>(["CREATED", "ACTIVE", "ALERTED"]);
const RATE_LIMIT_WINDOW_MS = 10_000;

export interface LocationActor {
  participantId: string;
  roomId: string;
  role: ParticipantRole;
}

export type LocationUpdateResult =
  | {
      ok: true;
      location: ParticipantLocationDto;
      rawAccuracyM: number;
      heartbeatOnly: boolean;
      roomStateVersion: number;
      serverTimestamp: string;
    }
  | {
      ok: false;
      code: ErrorCode;
      message: string;
    };

export type LocationStopResult =
  | {
      ok: true;
      participantId: string;
      roomId: string;
      roomStateVersion: number;
      serverTimestamp: string;
    }
  | {
      ok: false;
      code: ErrorCode;
      message: string;
    };

export interface LocationServiceDeps {
  getPrisma: () => PrismaClient;
  config: AppConfig;
}

interface LockedGuardRow {
  room_status: string;
  room_expires_at: Date;
  room_version: number;
  participant_status: string;
  participant_role: string;
}

interface ExistingLocationRow {
  participant_id: string;
  lat: number;
  lng: number;
  accuracy_m: number;
  speed_mps: number | null;
  heading_deg: number | null;
  battery_pct: number | null;
  sequence: number;
  captured_at: Date;
  received_at: Date;
}

export class LocationService {
  private readonly getPrisma: () => PrismaClient;
  private readonly maxUpdatesPer10s: number;
  private readonly maxClockSkewMs: number;
  private readonly rateTimestamps = new Map<string, number[]>();
  private readonly lastSequenceByParticipant = new Map<string, number>();
  private readonly participantQueues = new Map<string, Promise<void>>();

  constructor(deps: LocationServiceDeps) {
    this.getPrisma = deps.getPrisma;
    this.maxUpdatesPer10s =
      deps.config.tripPolicy.rate_limits.location_update_max_per_participant_per_10s;
    this.maxClockSkewMs = deps.config.geospatial.accuracy_gate.max_client_clock_skew_sec * 1000;
  }

  /**
   * Serializes per-participant location:update and location:stop calls so a slow UPSERT
   * can never land after a subsequent location:stop DELETE (TDD §2.1).
   */
  private enqueue<T>(participantId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.participantQueues.get(participantId) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined
    );
    this.participantQueues.set(participantId, tail);
    void tail.finally(() => {
      if (this.participantQueues.get(participantId) === tail) {
        this.participantQueues.delete(participantId);
      }
    });
    return resultPromise;
  }

  public clearParticipantMemory(participantId: string): void {
    this.rateTimestamps.delete(participantId);
    this.lastSequenceByParticipant.delete(participantId);
  }

  public handleLocationUpdate(
    actor: LocationActor,
    rawPayload: unknown
  ): Promise<LocationUpdateResult> {
    return this.enqueue(actor.participantId, () => this.processLocationUpdate(actor, rawPayload));
  }

  public handleLocationStop(actor: LocationActor): Promise<LocationStopResult> {
    return this.enqueue(actor.participantId, () => this.processLocationStop(actor));
  }

  private async processLocationUpdate(
    actor: LocationActor,
    rawPayload: unknown
  ): Promise<LocationUpdateResult> {
    if (!ALLOWED_LOCATION_ROLES.has(actor.role)) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Your role is not permitted to broadcast live locations.",
      };
    }

    const parsed = LocationUpdatePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "Invalid location update payload.",
      };
    }

    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const nowIso = nowDate.toISOString();
    const payload = parsed.data;

    // Sliding-window rate limit per participant (configs/trip_policy.yaml).
    const existingTimestamps = this.rateTimestamps.get(actor.participantId) ?? [];
    const recent = existingTimestamps.filter((ts) => nowMs - ts < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= this.maxUpdatesPer10s) {
      this.rateTimestamps.set(actor.participantId, recent);
      return {
        ok: false,
        code: "RATE_LIMITED",
        message: "Location update rate limit exceeded.",
      };
    }
    recent.push(nowMs);
    this.rateTimestamps.set(actor.participantId, recent);

    // Reject future capturedAt exceeding allowed clock skew.
    const capturedMs = Date.parse(payload.capturedAt);
    if (Number.isNaN(capturedMs) || capturedMs > nowMs + this.maxClockSkewMs) {
      return {
        ok: false,
        code: "VALIDATION_ERROR",
        message: "capturedAt exceeds allowed future clock skew.",
      };
    }

    const prisma = this.getPrisma();
    const inMemoryPrevSeq = this.lastSequenceByParticipant.get(actor.participantId) ?? null;

    const txResult = await prisma.$transaction(
      async (tx): Promise<LocationUpdateResult> => {
        // Guarded lock: FOR SHARE OF r, p serializes with concurrent Kill/Expire/Remove (FOR UPDATE).
        const guardRows = await tx.$queryRaw<LockedGuardRow[]>`
          SELECT
            r.status::text AS room_status,
            r.expires_at AS room_expires_at,
            r.version AS room_version,
            p.status::text AS participant_status,
            p.role::text AS participant_role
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

        if (!ALLOWED_LOCATION_ROLES.has(guard.participant_role as ParticipantRole)) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "Your role is not permitted to broadcast live locations.",
          };
        }

        const existingRows = await tx.$queryRaw<ExistingLocationRow[]>`
          SELECT
            participant_id,
            lat,
            lng,
            accuracy_m,
            speed_mps,
            heading_deg,
            battery_pct,
            sequence,
            captured_at,
            received_at
          FROM live_locations
          WHERE participant_id = ${actor.participantId}::uuid
            AND room_id = ${actor.roomId}::uuid
          FOR UPDATE
        `;
        const existing = existingRows[0] ?? null;

        const maxPrevSeq = Math.max(
          existing ? existing.sequence : -1,
          inMemoryPrevSeq !== null ? inMemoryPrevSeq : -1
        );
        if (maxPrevSeq >= 0 && payload.sequence <= maxPrevSeq) {
          return {
            ok: false,
            code: "VALIDATION_ERROR",
            message: "Out-of-order or duplicate location sequence.",
          };
        }

        if (payload.heartbeatOnly && !existing) {
          return {
            ok: false,
            code: "VALIDATION_ERROR",
            message: "Heartbeat cannot be accepted before an initial valid location fix.",
          };
        }

        const accuracyTier = classifyAccuracy(payload.accuracyM, Boolean(existing));
        let nextLocation: ParticipantLocationDto;

        if (!existing) {
          if (accuracyTier === "REJECT") {
            return {
              ok: false,
              code: "VALIDATION_ERROR",
              message: "Initial location fix accuracy exceeds maximum 500m threshold.",
            };
          }

          const speedMps = payload.speedMps ?? null;
          const headingDeg = payload.headingDeg ?? null;
          const batteryPct = payload.batteryPct ?? null;
          const capturedDate = new Date(capturedMs);

          await tx.$executeRaw`
            INSERT INTO live_locations (
              participant_id,
              room_id,
              lat,
              lng,
              geom,
              accuracy_m,
              speed_mps,
              heading_deg,
              battery_pct,
              sequence,
              captured_at,
              received_at
            )
            VALUES (
              ${actor.participantId}::uuid,
              ${actor.roomId}::uuid,
              ${payload.lat},
              ${payload.lng},
              ST_SetSRID(ST_MakePoint(${payload.lng}, ${payload.lat}), 4326)::geography,
              ${payload.accuracyM},
              ${speedMps},
              ${headingDeg},
              ${batteryPct},
              ${payload.sequence},
              ${capturedDate},
              ${nowDate}
            )
            ON CONFLICT (participant_id) DO UPDATE SET
              room_id = EXCLUDED.room_id,
              lat = EXCLUDED.lat,
              lng = EXCLUDED.lng,
              geom = EXCLUDED.geom,
              accuracy_m = EXCLUDED.accuracy_m,
              speed_mps = EXCLUDED.speed_mps,
              heading_deg = EXCLUDED.heading_deg,
              battery_pct = EXCLUDED.battery_pct,
              sequence = EXCLUDED.sequence,
              captured_at = EXCLUDED.captured_at,
              received_at = EXCLUDED.received_at
          `;

          nextLocation = {
            participantId: actor.participantId,
            lat: payload.lat,
            lng: payload.lng,
            accuracyM: payload.accuracyM,
            speedMps,
            headingDeg,
            batteryPct,
            sequence: payload.sequence,
            capturedAt: capturedDate.toISOString(),
            receivedAt: nowIso,
          };
        } else if (payload.heartbeatOnly || accuracyTier === "REJECT") {
          // ADR-021: Preserve existing PostGIS geom, coordinates, and captured_at; only refresh received_at & sequence.
          const nextBattery = payload.batteryPct ?? existing.battery_pct;

          await tx.$executeRaw`
            UPDATE live_locations
            SET
              battery_pct = ${nextBattery},
              sequence = ${payload.sequence},
              received_at = ${nowDate}
            WHERE participant_id = ${actor.participantId}::uuid
              AND room_id = ${actor.roomId}::uuid
          `;

          nextLocation = {
            participantId: actor.participantId,
            lat: existing.lat,
            lng: existing.lng,
            accuracyM: existing.accuracy_m,
            speedMps: existing.speed_mps,
            headingDeg: existing.heading_deg,
            batteryPct: nextBattery,
            sequence: payload.sequence,
            capturedAt: existing.captured_at.toISOString(),
            receivedAt: nowIso,
          };
        } else {
          const speedMps = payload.speedMps ?? null;
          const headingDeg = payload.headingDeg ?? null;
          const batteryPct = payload.batteryPct ?? null;
          const capturedDate = new Date(capturedMs);

          await tx.$executeRaw`
            UPDATE live_locations
            SET
              lat = ${payload.lat},
              lng = ${payload.lng},
              geom = ST_SetSRID(ST_MakePoint(${payload.lng}, ${payload.lat}), 4326)::geography,
              accuracy_m = ${payload.accuracyM},
              speed_mps = ${speedMps},
              heading_deg = ${headingDeg},
              battery_pct = ${batteryPct},
              sequence = ${payload.sequence},
              captured_at = ${capturedDate},
              received_at = ${nowDate}
            WHERE participant_id = ${actor.participantId}::uuid
              AND room_id = ${actor.roomId}::uuid
          `;

          nextLocation = {
            participantId: actor.participantId,
            lat: payload.lat,
            lng: payload.lng,
            accuracyM: payload.accuracyM,
            speedMps,
            headingDeg,
            batteryPct,
            sequence: payload.sequence,
            capturedAt: capturedDate.toISOString(),
            receivedAt: nowIso,
          };
        }

        await tx.$executeRaw`
          UPDATE trip_participants
          SET last_seen_at = ${nowDate}, is_online = true
          WHERE id = ${actor.participantId}::uuid
            AND room_id = ${actor.roomId}::uuid
        `;

        return {
          ok: true,
          location: nextLocation,
          rawAccuracyM: payload.accuracyM,
          heartbeatOnly: Boolean(payload.heartbeatOnly),
          roomStateVersion: guard.room_version,
          serverTimestamp: nowIso,
        };
      },
      { timeout: 10_000 }
    );

    if (txResult.ok) {
      this.lastSequenceByParticipant.set(actor.participantId, txResult.location.sequence);
    }

    return txResult;
  }

  private async processLocationStop(actor: LocationActor): Promise<LocationStopResult> {
    if (!ALLOWED_LOCATION_ROLES.has(actor.role)) {
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "Your role is not permitted to broadcast live locations.",
      };
    }

    const prisma = this.getPrisma();
    const nowDate = new Date();
    const nowIso = nowDate.toISOString();

    return prisma.$transaction(
      async (tx): Promise<LocationStopResult> => {
        const guardRows = await tx.$queryRaw<LockedGuardRow[]>`
          SELECT
            r.status::text AS room_status,
            r.expires_at AS room_expires_at,
            r.version AS room_version,
            p.status::text AS participant_status,
            p.role::text AS participant_role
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
          guard.room_expires_at.getTime() <= nowDate.getTime()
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

        await tx.$executeRaw`
          DELETE FROM live_locations
          WHERE participant_id = ${actor.participantId}::uuid
            AND room_id = ${actor.roomId}::uuid
        `;

        await tx.$executeRaw`
          UPDATE trip_participants
          SET last_seen_at = ${nowDate}
          WHERE id = ${actor.participantId}::uuid
            AND room_id = ${actor.roomId}::uuid
        `;

        return {
          ok: true,
          participantId: actor.participantId,
          roomId: actor.roomId,
          roomStateVersion: guard.room_version,
          serverTimestamp: nowIso,
        };
      },
      { timeout: 10_000 }
    );
  }
}
