import type { ParticipantRole, SafetyAlertDto } from "@rastalive/contracts";
import { Prisma, type PrismaClient, type VehicleType } from "../../generated/prisma/client";
import type {
  LocationActor,
  LocationStopResult,
  LocationUpdateResult,
} from "../location/locationService";

export type PurgeReason = "KILLED" | "COMPLETED" | "EXPIRED";

const TERMINAL_ROOM_STATUSES = new Set<string>(["COMPLETED", "EXPIRED", "KILLED"]);

export interface PurgeNotificationPayload {
  roomId: string;
  reason: PurgeReason;
  roomStateVersion: number;
  serverTimestamp: string;
}

export interface ParticipantRemovedNotificationPayload {
  roomId: string;
  participantId: string;
  displayName: string;
  role: ParticipantRole;
  vehicleType: VehicleType;
  action: "REMOVED" | "LEFT";
  roomStateVersion: number;
  serverTimestamp: string;
}

export interface SafetyAlertNotificationPayload {
  roomId: string;
  roomStateVersion: number;
  serverTimestamp: string;
  alert: SafetyAlertDto;
}

export interface PurgeRoomNotifier {
  notifyRoomPurged(payload: PurgeNotificationPayload): Promise<void>;
  notifyParticipantRemoved(payload: ParticipantRemovedNotificationPayload): Promise<void>;
  notifySafetyAlert?(payload: SafetyAlertNotificationPayload): void;
  onTripRouteUpdated?(roomId: string): void;
  ingestLocationUpdate?(actor: LocationActor, rawPayload: unknown): Promise<LocationUpdateResult>;
  ingestLocationStop?(actor: LocationActor): Promise<LocationStopResult>;
}

export interface PurgeRoomParams {
  getPrisma: () => PrismaClient;
  roomId: string;
  reason: PurgeReason;
  actorId?: string | null;
  notifier?: PurgeRoomNotifier | null;
}

export interface PurgeRoomResult {
  roomId: string;
  status: PurgeReason;
  endedAt: string;
  alreadyEnded: boolean;
  notFound: boolean;
  roomStateVersion: number;
}

interface LockedTripRoomRow {
  id: string;
  status: string;
  version: number;
  killed_at: Date | null;
  completed_at: Date | null;
}

/**
 * Single atomic purge entry point shared by Kill Room, Complete Trip, and TTL Expiry (ADR-017).
 *
 * Acquires `SELECT ... FOR UPDATE` on `trip_rooms` so it serializes cleanly against concurrent
 * `FOR SHARE OF r, p` transactions in LocationService and FlareService — guaranteeing zero
 * resurrected `live_locations` rows once the room is purged.
 */
export async function purgeRoom(params: PurgeRoomParams): Promise<PurgeRoomResult> {
  const { getPrisma, roomId, reason, actorId = null, notifier = null } = params;
  const prisma = getPrisma();
  const now = new Date();
  const nowIso = now.toISOString();

  const txResult = await prisma.$transaction(
    async (tx): Promise<PurgeRoomResult> => {
      const lockedRows = await tx.$queryRaw<LockedTripRoomRow[]>`
        SELECT id, status::text AS status, version, killed_at, completed_at
        FROM trip_rooms
        WHERE id = ${roomId}::uuid
        FOR UPDATE
      `;

      const room = lockedRows[0];
      if (!room) {
        return {
          roomId,
          status: reason,
          endedAt: nowIso,
          alreadyEnded: false,
          notFound: true,
          roomStateVersion: 1,
        };
      }

      if (TERMINAL_ROOM_STATUSES.has(room.status)) {
        // Idempotent backstop: ensure active coordinates are empty even if previously closed.
        await tx.$executeRaw`
          DELETE FROM live_locations WHERE room_id = ${roomId}::uuid
        `;
        const priorEnded = room.killed_at ?? room.completed_at ?? now;
        return {
          roomId,
          status: room.status as PurgeReason,
          endedAt: priorEnded.toISOString(),
          alreadyEnded: true,
          notFound: false,
          roomStateVersion: room.version,
        };
      }

      const nextVersion = room.version + 1;

      // 1. Transition room to terminal state, release short_code, and scrub room metadata.
      await tx.tripRoom.update({
        where: { id: roomId },
        data: {
          status: reason,
          shortCode: null,
          title: "Ended trip",
          destinationLabel: null,
          destinationLat: null,
          destinationLng: null,
          routeGeojson: Prisma.DbNull,
          version: nextVersion,
          killedAt: reason === "KILLED" ? now : null,
          completedAt: reason === "COMPLETED" || reason === "EXPIRED" ? now : null,
        },
      });

      // 2. Revoke all invites (rows/digests remain so old links receive 410 TRIP_ENDED).
      await tx.tripInvite.updateMany({
        where: { roomId, revokedAt: null },
        data: { revokedAt: now },
      });

      // 3. Delete all live locations, flares, guide pins, safety alerts, push subscriptions, and event receipts.
      await tx.$executeRaw`DELETE FROM live_locations WHERE room_id = ${roomId}::uuid`;
      await tx.$executeRaw`DELETE FROM road_flares WHERE room_id = ${roomId}::uuid`;
      await tx.$executeRaw`DELETE FROM guide_waypoints WHERE room_id = ${roomId}::uuid`;
      await tx.$executeRaw`DELETE FROM safety_alerts WHERE room_id = ${roomId}::uuid`;
      await tx.$executeRaw`DELETE FROM push_subscriptions WHERE room_id = ${roomId}::uuid`;
      await tx.$executeRaw`
        DELETE FROM event_receipts
        WHERE participant_id IN (
          SELECT id FROM trip_participants WHERE room_id = ${roomId}::uuid
        )
      `;

      // 4. Scrub participant metadata and mark offline.
      await tx.tripParticipant.updateMany({
        where: { roomId },
        data: {
          displayName: "Former member",
          vehicleInfo: null,
          isOnline: false,
          lastSeenAt: now,
        },
      });

      // 5. Record redacted security audit event (ZERO coordinates, names, or secrets).
      await tx.roomAuditEvent.create({
        data: {
          roomId,
          actorId,
          action: `ROOM_${reason}`,
          metadataRedacted: { reason },
        },
      });

      return {
        roomId,
        status: reason,
        endedAt: nowIso,
        alreadyEnded: false,
        notFound: false,
        roomStateVersion: nextVersion,
      };
    },
    { timeout: 15_000 }
  );

  // Post-commit realtime broadcast & forced socket disconnect.
  if (!txResult.notFound && !txResult.alreadyEnded && notifier) {
    await notifier.notifyRoomPurged({
      roomId,
      reason,
      roomStateVersion: txResult.roomStateVersion,
      serverTimestamp: nowIso,
    });
  }

  return txResult;
}
