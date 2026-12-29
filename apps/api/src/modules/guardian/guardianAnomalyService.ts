import {
  SafetyAlertDtoSchema,
  haversineMeters,
  type ParticipantLocationDto,
  type SafetyAlertDto,
  type SafetyAlertTypeSchema,
} from "@rastalive/contracts";
import type { z } from "zod";
import type { AppConfig, GeospatialConfig } from "../../config";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";
import { logger } from "../../lib/logger";

export type SafetyAlertType = z.infer<typeof SafetyAlertTypeSchema>;
export type GuardianAnomalyThresholds = GeospatialConfig["guardian_anomalies_phase_2"];

const ACTIVE_ROOM_STATUSES = new Set<string>(["CREATED", "ACTIVE", "ALERTED"]);
const DEFAULT_SIGNAL_SWEEP_INTERVAL_MS = 15_000;

/**
 * Strictly calm, advisory wording per ADR-010 (never implies confirmed danger or automatic dispatch).
 */
export function formatGuardianAdvisoryMessage(alertType: SafetyAlertType | string): string {
  switch (alertType) {
    case "OFF_ROUTE":
      return "Traveler appears off the planned route — check in with traveler.";
    case "UNPLANNED_STOP":
      return "No movement detected for several minutes — check in with traveler.";
    case "LOW_BATTERY":
      return "Traveler's phone battery is low — check in with traveler.";
    case "SIGNAL_LOST":
      return "No recent location update — check in with traveler.";
    case "MANUAL_EMERGENCY":
      return "Emergency alert triggered by traveler — check in or contact local help.";
    default:
      return "Possible trip anomaly — check in with traveler.";
  }
}

export interface SenderAnomalyTrackerState {
  offRouteSinceMs: number | null;
  stopAnchor: {
    lat: number;
    lng: number;
    startedAtMs: number;
  } | null;
}

export interface OffRouteEvaluationResult {
  nextOffRouteSinceMs: number | null;
  action: "IGNORE" | "BREACH_SUSTAINED" | "BREACH_PENDING" | "RECOVERED";
  durationSec: number;
}

/**
 * Pure sustained off-route state evaluation (testable without DB).
 * Ignores heartbeatOnly, low-accuracy (> rejectAboveM), and stale fixes to prevent false alarms.
 */
export function evaluateOffRouteState(params: {
  priorOffRouteSinceMs: number | null;
  distanceFromRouteM: number | null;
  rawAccuracyM: number;
  heartbeatOnly: boolean;
  positionAgeSec: number;
  nowMs: number;
  rejectAccuracyAboveM: number;
  positionStaleAfterSec: number;
  thresholds: Pick<GuardianAnomalyThresholds, "off_route_distance_m" | "off_route_persist_sec">;
}): OffRouteEvaluationResult {
  if (
    params.heartbeatOnly ||
    params.rawAccuracyM > params.rejectAccuracyAboveM ||
    params.positionAgeSec > params.positionStaleAfterSec ||
    params.distanceFromRouteM === null ||
    !Number.isFinite(params.distanceFromRouteM)
  ) {
    return {
      nextOffRouteSinceMs: params.priorOffRouteSinceMs,
      action: "IGNORE",
      durationSec: 0,
    };
  }

  if (params.distanceFromRouteM > params.thresholds.off_route_distance_m) {
    const startedAt = params.priorOffRouteSinceMs ?? params.nowMs;
    const durationSec = Math.max(0, (params.nowMs - startedAt) / 1000);
    if (durationSec >= params.thresholds.off_route_persist_sec) {
      return {
        nextOffRouteSinceMs: startedAt,
        action: "BREACH_SUSTAINED",
        durationSec: Math.round(durationSec),
      };
    }
    return {
      nextOffRouteSinceMs: startedAt,
      action: "BREACH_PENDING",
      durationSec: Math.round(durationSec),
    };
  }

  return {
    nextOffRouteSinceMs: null,
    action: "RECOVERED",
    durationSec: 0,
  };
}

export interface UnplannedStopEvaluationResult {
  nextStopAnchor: { lat: number; lng: number; startedAtMs: number };
  action: "MOVED" | "STOP_PENDING" | "STOP_SUPPRESSED_DEST" | "STOP_SUPPRESSED_FLARE" | "STOP_SUSTAINED";
  durationSec: number;
}

/**
 * Pure unplanned-stop state evaluation across consecutive fixes (including heartbeats).
 * Suppresses near-destination stops (<= 300m) and stops with active CHAI/FUEL flares.
 */
export function evaluateUnplannedStopState(params: {
  priorStopAnchor: { lat: number; lng: number; startedAtMs: number } | null;
  lat: number;
  lng: number;
  destination: { lat: number; lng: number } | null;
  hasActiveChaiOrFuelFlare: boolean;
  nowMs: number;
  thresholds: Pick<
    GuardianAnomalyThresholds,
    "unplanned_stop_radius_m" | "unplanned_stop_persist_sec" | "unplanned_stop_min_dest_distance_m"
  >;
}): UnplannedStopEvaluationResult {
  if (!params.priorStopAnchor) {
    return {
      nextStopAnchor: { lat: params.lat, lng: params.lng, startedAtMs: params.nowMs },
      action: "MOVED",
      durationSec: 0,
    };
  }

  const displacementM = haversineMeters(
    params.priorStopAnchor.lat,
    params.priorStopAnchor.lng,
    params.lat,
    params.lng
  );

  if (displacementM >= params.thresholds.unplanned_stop_radius_m) {
    return {
      nextStopAnchor: { lat: params.lat, lng: params.lng, startedAtMs: params.nowMs },
      action: "MOVED",
      durationSec: 0,
    };
  }

  const durationSec = Math.max(0, (params.nowMs - params.priorStopAnchor.startedAtMs) / 1000);
  if (durationSec < params.thresholds.unplanned_stop_persist_sec) {
    return {
      nextStopAnchor: params.priorStopAnchor,
      action: "STOP_PENDING",
      durationSec: Math.round(durationSec),
    };
  }

  if (params.destination) {
    const distToDestM = haversineMeters(
      params.lat,
      params.lng,
      params.destination.lat,
      params.destination.lng
    );
    if (distToDestM <= params.thresholds.unplanned_stop_min_dest_distance_m) {
      return {
        nextStopAnchor: params.priorStopAnchor,
        action: "STOP_SUPPRESSED_DEST",
        durationSec: Math.round(durationSec),
      };
    }
  }

  if (params.hasActiveChaiOrFuelFlare) {
    return {
      nextStopAnchor: params.priorStopAnchor,
      action: "STOP_SUPPRESSED_FLARE",
      durationSec: Math.round(durationSec),
    };
  }

  return {
    nextStopAnchor: params.priorStopAnchor,
    action: "STOP_SUSTAINED",
    durationSec: Math.round(durationSec),
  };
}

export interface EmittedSafetyAlert {
  roomId: string;
  roomStateVersion: number;
  serverTimestamp: string;
  alert: SafetyAlertDto;
}

export interface GuardianAlertNotifier {
  notifySafetyAlert(payload: EmittedSafetyAlert): void;
}

export interface GuardianAnomalyServiceDeps {
  getPrisma: () => PrismaClient;
  config: AppConfig;
  notifier?: GuardianAlertNotifier | null;
}

interface LockedSafeTripRow {
  id: string;
  mode: string;
  status: string;
  version: number;
  expires_at: Date;
  destination_lat: number | null;
  destination_lng: number | null;
  has_route: boolean;
}

interface PostGisDistanceRow {
  distance_m: number | null;
}

interface SignalLostCandidateRow {
  room_id: string;
  participant_id: string;
  received_at: Date;
}

function toSafetyAlertDto(row: {
  id: string;
  roomId: string;
  participantId: string;
  alertType: string;
  status: string;
  createdAt: Date;
}): SafetyAlertDto {
  return SafetyAlertDtoSchema.parse({
    id: row.id,
    roomId: row.roomId,
    participantId: row.participantId,
    alertType: row.alertType,
    status: row.status,
    advisoryMessage: formatGuardianAdvisoryMessage(row.alertType),
    createdAt: row.createdAt.toISOString(),
  });
}

export class GuardianAnomalyService {
  private readonly getPrisma: () => PrismaClient;
  private readonly thresholds: GuardianAnomalyThresholds;
  private readonly rejectAccuracyAboveM: number;
  private readonly positionStaleAfterSec: number;
  private notifier: GuardianAlertNotifier | null;
  private readonly trackerByKey = new Map<string, SenderAnomalyTrackerState>();

  constructor(deps: GuardianAnomalyServiceDeps) {
    this.getPrisma = deps.getPrisma;
    this.thresholds = deps.config.geospatial.guardian_anomalies_phase_2;
    this.rejectAccuracyAboveM = deps.config.geospatial.accuracy_gate.reject_above_m;
    this.positionStaleAfterSec = deps.config.geospatial.freshness_ui_thresholds_sec.position_stale_after_sec;
    this.notifier = deps.notifier ?? null;
  }

  public setNotifier(notifier: GuardianAlertNotifier | null): void {
    this.notifier = notifier;
  }

  private stateKey(roomId: string, participantId: string): string {
    return `${roomId}:${participantId}`;
  }

  public clearRoomMemory(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const key of this.trackerByKey.keys()) {
      if (key.startsWith(prefix)) {
        this.trackerByKey.delete(key);
      }
    }
  }

  public clearRoomOffRouteTimers(roomId: string): void {
    const prefix = `${roomId}:`;
    for (const [key, state] of this.trackerByKey.entries()) {
      if (key.startsWith(prefix)) {
        state.offRouteSinceMs = null;
      }
    }
  }

  public clearParticipantMemory(participantId: string): void {
    const suffix = `:${participantId}`;
    for (const key of this.trackerByKey.keys()) {
      if (key.endsWith(suffix)) {
        this.trackerByKey.delete(key);
      }
    }
  }

  /**
   * Evaluates OFF_ROUTE (via PostGIS ST_Distance), UNPLANNED_STOP, LOW_BATTERY, and SIGNAL_LOST
   * recovery after an accepted location update on an active SAFE_TRIP room.
   *
   * Acquires `FOR UPDATE` on `trip_rooms` (max 1 sender per SAFE_TRIP) so it serializes cleanly
   * against `purgeRoom()` and `evaluateSignalLostTick()` without `FOR SHARE` -> `UPDATE` deadlocks,
   * preventing any orphan `safety_alerts` rows after Kill/Expire.
   */
  public async evaluateAfterLocationUpdate(params: {
    roomId: string;
    participantId: string;
    location: ParticipantLocationDto;
    rawAccuracyM: number;
    heartbeatOnly: boolean;
    nowMs?: number;
  }): Promise<EmittedSafetyAlert[]> {
    const nowMs = params.nowMs ?? Date.now();
    const now = new Date(nowMs);
    const nowIso = now.toISOString();
    const prisma = this.getPrisma();

    const key = this.stateKey(params.roomId, params.participantId);
    const prior = this.trackerByKey.get(key) ?? {
      offRouteSinceMs: null,
      stopAnchor: null,
    };

    let nextOffRouteSinceMs = prior.offRouteSinceMs;
    let nextStopAnchor = prior.stopAnchor;

    const txOutcome = await prisma.$transaction(
      async (tx): Promise<{ evaluated: boolean; emitted: EmittedSafetyAlert[] }> => {
        const lockedRooms = await tx.$queryRaw<LockedSafeTripRow[]>`
          SELECT
            id,
            mode::text AS mode,
            status::text AS status,
            version,
            expires_at,
            destination_lat,
            destination_lng,
            (route_geojson IS NOT NULL) AS has_route
          FROM trip_rooms
          WHERE id = ${params.roomId}::uuid
          FOR UPDATE
        `;

        const room = lockedRooms[0];
        if (
          !room ||
          room.mode !== "SAFE_TRIP" ||
          !ACTIVE_ROOM_STATUSES.has(room.status) ||
          room.expires_at.getTime() <= nowMs
        ) {
          return { evaluated: false, emitted: [] };
        }

        const member = await tx.tripParticipant.findFirst({
          where: {
            id: params.participantId,
            roomId: params.roomId,
            status: "JOINED",
            role: { in: ["CREATOR", "TRAVELER"] },
          },
          select: { id: true },
        });
        if (!member) {
          return { evaluated: false, emitted: [] };
        }

        const existingActiveAlerts = await tx.safetyAlert.findMany({
          where: {
            roomId: params.roomId,
            participantId: params.participantId,
            status: { in: ["OPEN", "ACKNOWLEDGED"] },
          },
          select: { id: true, alertType: true, status: true, createdAt: true },
        });

        const hasActiveAlert = (type: SafetyAlertType): boolean =>
          existingActiveAlerts.some(
            (a) => a.alertType === type && (a.status === "OPEN" || a.status === "ACKNOWLEDGED")
          );

        const alertsToBroadcast: EmittedSafetyAlert[] = [];
        let versionCounter = room.version;

        const resolveActiveAlert = async (type: SafetyAlertType): Promise<void> => {
          const matching = existingActiveAlerts.filter(
            (a) => a.alertType === type && (a.status === "OPEN" || a.status === "ACKNOWLEDGED")
          );
          if (matching.length === 0) return;
          const ids = matching.map((a) => a.id);
          await tx.safetyAlert.updateMany({
            where: { id: { in: ids } },
            data: { status: "RESOLVED", resolvedAt: now },
          });
          for (const item of matching) {
            item.status = "RESOLVED";
            versionCounter += 1;
            alertsToBroadcast.push({
              roomId: params.roomId,
              roomStateVersion: versionCounter,
              serverTimestamp: nowIso,
              alert: toSafetyAlertDto({
                id: item.id,
                roomId: params.roomId,
                participantId: params.participantId,
                alertType: item.alertType,
                status: "RESOLVED",
                createdAt: item.createdAt,
              }),
            });
          }
        };

        const createAlertOnce = async (
          alertType: SafetyAlertType,
          detail: Prisma.InputJsonValue
        ): Promise<void> => {
          if (hasActiveAlert(alertType)) return;
          const created = await tx.safetyAlert.create({
            data: {
              roomId: params.roomId,
              participantId: params.participantId,
              alertType,
              status: "OPEN",
              detail,
            },
          });
          existingActiveAlerts.push({
            id: created.id,
            alertType,
            status: "OPEN",
            createdAt: created.createdAt,
          });
          versionCounter += 1;
          alertsToBroadcast.push({
            roomId: params.roomId,
            roomStateVersion: versionCounter,
            serverTimestamp: nowIso,
            alert: toSafetyAlertDto(created),
          });
        };

        // 1. SIGNAL_LOST recovery whenever a fresh location update arrives.
        await resolveActiveAlert("SIGNAL_LOST");

        // 2. OFF_ROUTE check using PostGIS ST_Distance on geography(Point, 4326) vs route_geojson.
        if (room.has_route) {
          const capturedMs = Date.parse(params.location.capturedAt);
          const positionAgeSec = Number.isFinite(capturedMs)
            ? Math.max(0, (nowMs - capturedMs) / 1000)
            : Number.POSITIVE_INFINITY;

          let distanceFromRouteM: number | null = null;
          if (
            !params.heartbeatOnly &&
            params.rawAccuracyM <= this.rejectAccuracyAboveM &&
            positionAgeSec <= this.positionStaleAfterSec
          ) {
            const distRows = await tx.$queryRaw<PostGisDistanceRow[]>`
              SELECT ST_Distance(
                ll.geom,
                ST_SetSRID(ST_GeomFromGeoJSON(r.route_geojson::text), 4326)::geography
              )::double precision AS distance_m
              FROM live_locations ll
              JOIN trip_rooms r ON r.id = ll.room_id
              WHERE ll.participant_id = ${params.participantId}::uuid
                AND ll.room_id = ${params.roomId}::uuid
                AND ll.geom IS NOT NULL
                AND r.route_geojson IS NOT NULL
            `;
            const rawDist = distRows[0]?.distance_m;
            distanceFromRouteM =
              typeof rawDist === "number" && Number.isFinite(rawDist) ? rawDist : null;
          }

          const offRouteEval = evaluateOffRouteState({
            priorOffRouteSinceMs: prior.offRouteSinceMs,
            distanceFromRouteM,
            rawAccuracyM: params.rawAccuracyM,
            heartbeatOnly: params.heartbeatOnly,
            positionAgeSec,
            nowMs,
            rejectAccuracyAboveM: this.rejectAccuracyAboveM,
            positionStaleAfterSec: this.positionStaleAfterSec,
            thresholds: this.thresholds,
          });
          nextOffRouteSinceMs = offRouteEval.nextOffRouteSinceMs;

          if (offRouteEval.action === "BREACH_SUSTAINED") {
            await createAlertOnce("OFF_ROUTE", {
              distanceMeters: Math.round(distanceFromRouteM ?? 0),
              durationSec: offRouteEval.durationSec,
            });
          } else if (offRouteEval.action === "RECOVERED") {
            await resolveActiveAlert("OFF_ROUTE");
          }
        } else {
          nextOffRouteSinceMs = null;
        }

        // 3. UNPLANNED_STOP check across consecutive fixes (including heartbeats).
        const activeStopFlares = await tx.roadFlare.count({
          where: {
            roomId: params.roomId,
            status: "ACTIVE",
            expiresAt: { gt: now },
            flareType: { in: ["CHAI", "FUEL"] },
          },
        });

        const destination =
          room.destination_lat !== null && room.destination_lng !== null
            ? { lat: room.destination_lat, lng: room.destination_lng }
            : null;

        const stopEval = evaluateUnplannedStopState({
          priorStopAnchor: prior.stopAnchor,
          lat: params.location.lat,
          lng: params.location.lng,
          destination,
          hasActiveChaiOrFuelFlare: activeStopFlares > 0,
          nowMs,
          thresholds: this.thresholds,
        });
        nextStopAnchor = stopEval.nextStopAnchor;

        if (stopEval.action === "STOP_SUSTAINED") {
          await createAlertOnce("UNPLANNED_STOP", {
            durationSec: stopEval.durationSec,
          });
        } else if (stopEval.action === "MOVED") {
          await resolveActiveAlert("UNPLANNED_STOP");
        }

        // 4. LOW_BATTERY check (optional OS telemetry only).
        if (typeof params.location.batteryPct === "number") {
          if (params.location.batteryPct < this.thresholds.low_battery_pct) {
            await createAlertOnce("LOW_BATTERY", {
              batteryPct: params.location.batteryPct,
            });
          } else {
            await resolveActiveAlert("LOW_BATTERY");
          }
        }

        if (versionCounter !== room.version) {
          await tx.tripRoom.update({
            where: { id: params.roomId },
            data: { version: versionCounter },
          });
        }

        return { evaluated: true, emitted: alertsToBroadcast };
      },
      { timeout: 15_000 }
    );

    if (txOutcome.evaluated) {
      this.trackerByKey.set(key, {
        offRouteSinceMs: nextOffRouteSinceMs,
        stopAnchor: nextStopAnchor,
      });
    }

    if (this.notifier) {
      for (const item of txOutcome.emitted) {
        this.notifier.notifySafetyAlert(item);
      }
    }

    return txOutcome.emitted;
  }

  /**
   * Periodic sweep for SIGNAL_LOST across active unexpired SAFE_TRIP rooms whose sender has
   * already transmitted at least one fix (`live_locations` row exists) older than `signal_lost_sec`.
   */
  public async evaluateSignalLostTick(nowMs: number = Date.now()): Promise<EmittedSafetyAlert[]> {
    const now = new Date(nowMs);
    const nowIso = now.toISOString();
    const cutoff = new Date(nowMs - this.thresholds.signal_lost_sec * 1000);
    const prisma = this.getPrisma();

    // Joining live_locations ensures we never alert before a traveler has sent their first fix.
    const candidates = await prisma.$queryRaw<SignalLostCandidateRow[]>`
      SELECT ll.room_id, ll.participant_id, ll.received_at
      FROM live_locations ll
      JOIN trip_rooms r ON r.id = ll.room_id
      JOIN trip_participants p ON p.id = ll.participant_id AND p.room_id = ll.room_id
      WHERE r.mode = 'SAFE_TRIP'
        AND r.status IN ('CREATED', 'ACTIVE', 'ALERTED')
        AND r.expires_at > ${now}
        AND p.status = 'JOINED'
        AND p.role IN ('CREATOR', 'TRAVELER')
        AND ll.received_at <= ${cutoff}
    `;

    const emitted: EmittedSafetyAlert[] = [];

    for (const candidate of candidates) {
      const alertEvent = await prisma.$transaction(
        async (tx): Promise<EmittedSafetyAlert | null> => {
          const lockedRooms = await tx.$queryRaw<
            Array<{ mode: string; status: string; version: number; expires_at: Date }>
          >`
            SELECT mode::text AS mode, status::text AS status, version, expires_at
            FROM trip_rooms
            WHERE id = ${candidate.room_id}::uuid
            FOR UPDATE
          `;

          const room = lockedRooms[0];
          if (
            !room ||
            room.mode !== "SAFE_TRIP" ||
            !ACTIVE_ROOM_STATUSES.has(room.status) ||
            room.expires_at.getTime() <= nowMs
          ) {
            return null;
          }

          const loc = await tx.liveLocation.findUnique({
            where: { participantId: candidate.participant_id },
            select: { receivedAt: true, roomId: true },
          });
          if (
            !loc ||
            loc.roomId !== candidate.room_id ||
            loc.receivedAt.getTime() > cutoff.getTime()
          ) {
            return null;
          }

          const existing = await tx.safetyAlert.findFirst({
            where: {
              roomId: candidate.room_id,
              participantId: candidate.participant_id,
              alertType: "SIGNAL_LOST",
              status: { in: ["OPEN", "ACKNOWLEDGED"] },
            },
            select: { id: true },
          });
          if (existing) {
            return null;
          }

          const silentSec = Math.round((nowMs - loc.receivedAt.getTime()) / 1000);
          const created = await tx.safetyAlert.create({
            data: {
              roomId: candidate.room_id,
              participantId: candidate.participant_id,
              alertType: "SIGNAL_LOST",
              status: "OPEN",
              detail: { silentSec },
            },
          });

          const nextVersion = room.version + 1;
          await tx.tripRoom.update({
            where: { id: candidate.room_id },
            data: { version: nextVersion },
          });

          return {
            roomId: candidate.room_id,
            roomStateVersion: nextVersion,
            serverTimestamp: nowIso,
            alert: toSafetyAlertDto(created),
          };
        },
        { timeout: 15_000 }
      );

      if (alertEvent) {
        emitted.push(alertEvent);
        this.notifier?.notifySafetyAlert(alertEvent);
      }
    }

    return emitted;
  }
}

export interface GuardianMonitorHandle {
  runNow: () => Promise<EmittedSafetyAlert[]>;
  stop: () => void;
}

export function startGuardianMonitor(params: {
  service: GuardianAnomalyService;
  intervalMs?: number;
}): GuardianMonitorHandle {
  const { service, intervalMs = DEFAULT_SIGNAL_SWEEP_INTERVAL_MS } = params;
  let running = false;

  const runNow = async (): Promise<EmittedSafetyAlert[]> => {
    if (running) return [];
    running = true;
    try {
      return await service.evaluateSignalLostTick();
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void runNow().catch((err: unknown) => {
      logger.warn(
        {
          event: "guardian_signal_monitor_error",
          errorName: err instanceof Error ? err.name : "UnknownError",
        },
        "Guardian signal-loss monitor sweep failed"
      );
    });
  }, intervalMs);
  timer.unref();

  return {
    runNow,
    stop: () => {
      clearInterval(timer);
    },
  };
}
