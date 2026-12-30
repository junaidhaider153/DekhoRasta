import type { ParticipantRole } from "@rastalive/contracts";
import type { AppConfig } from "../../config";
import type { PrismaClient, VehicleType } from "../../generated/prisma/client";
import { logger } from "../../lib/logger";
import { purgeRoom, type PurgeRoomNotifier } from "./purgeRoom";

const ACTIVE_ROOM_STATUSES = ["CREATED", "ACTIVE", "ALERTED"] as const;
const MAX_EXPIRE_BATCH = 50;

export interface RoomSweepStats {
  expiredCount: number;
  hardDeletedCount: number;
  releasedCount: number;
}

export interface RoomSweepOptions {
  getPrisma: () => PrismaClient;
  tombstoneHours: number;
  notifier?: PurgeRoomNotifier | null;
  now?: () => Date;
  releaseAfterMinutes?: number;
}

/** Presence lives in this single process, so nobody is online when it boots. */
export async function resetPresence(prisma: PrismaClient): Promise<void> {
  await prisma.tripParticipant.updateMany({ where: { isOnline: true }, data: { isOnline: false } });
}

/**
 * Frees seats held by joins that never connected: last_seen_at still equals joined_at.
 * Any socket connection or location post moves last_seen_at, so real members are kept.
 */
async function releaseNeverConnected(
  prisma: PrismaClient,
  now: Date,
  minutes: number,
  notifier: PurgeRoomNotifier | null
): Promise<number> {
  const cutoff = new Date(now.getTime() - minutes * 60 * 1000);
  const released = await prisma.$queryRaw<
    Array<{
      id: string;
      room_id: string;
      display_name: string;
      role: ParticipantRole;
      vehicle_type: VehicleType;
      version: number;
    }>
  >`
    WITH locked AS MATERIALIZED (
      -- Lock rooms before members: the same order as join, removal and purge, to avoid deadlocks.
      SELECT r.id
      FROM trip_rooms r
      WHERE r.status IN ('CREATED', 'ACTIVE', 'ALERTED')
        AND EXISTS (
          SELECT 1 FROM trip_participants c
          WHERE c.room_id = r.id AND c.status = 'JOINED' AND c.role <> 'CREATOR'
            AND c.is_online = false AND c.last_seen_at <= c.joined_at AND c.joined_at <= ${cutoff}
        )
      ORDER BY r.id
      FOR UPDATE
    ), gone AS (
      UPDATE trip_participants p
      SET status = 'LEFT', left_at = ${now}
      FROM locked
      WHERE p.room_id = locked.id
        AND p.status = 'JOINED'
        AND p.role <> 'CREATOR'
        AND p.is_online = false
        AND p.last_seen_at <= p.joined_at
        AND p.joined_at <= ${cutoff}
      RETURNING p.id, p.room_id, p.display_name, p.role::text AS role, p.vehicle_type::text AS vehicle_type
    ), bumped AS (
      UPDATE trip_rooms SET version = version + 1
      WHERE id IN (SELECT room_id FROM gone)
      RETURNING id, version
    )
    SELECT gone.*, bumped.version FROM gone JOIN bumped ON bumped.id = gone.room_id
  `;

  for (const member of released) {
    await notifier?.notifyParticipantRemoved?.({
      roomId: member.room_id,
      participantId: member.id,
      displayName: member.display_name,
      role: member.role,
      vehicleType: member.vehicle_type,
      action: "LEFT",
      roomStateVersion: member.version,
      serverTimestamp: now.toISOString(),
    });
  }
  return released.length;
}

/**
 * Single sweep pass:
 * 1. Finds expired active rooms and runs unified purgeRoom(..., "EXPIRED").
 * 2. Hard-deletes ended room tombstones older than tombstoneHours (default 24h; cascades).
 */
export async function runRoomSweepOnce(options: RoomSweepOptions): Promise<RoomSweepStats> {
  const { getPrisma, tombstoneHours, notifier = null } = options;
  const now = options.now ? options.now() : new Date();
  const prisma = getPrisma();

  const overdueRooms = await prisma.tripRoom.findMany({
    where: {
      status: { in: [...ACTIVE_ROOM_STATUSES] },
      expiresAt: { lte: now },
    },
    select: { id: true },
    take: MAX_EXPIRE_BATCH,
  });

  let expiredCount = 0;
  for (const room of overdueRooms) {
    const res = await purgeRoom({
      getPrisma,
      roomId: room.id,
      reason: "EXPIRED",
      actorId: null,
      notifier,
    });
    if (!res.notFound && !res.alreadyEnded) {
      expiredCount += 1;
    }
  }

  const tombstoneCutoff = new Date(now.getTime() - tombstoneHours * 60 * 60 * 1000);
  const hardDeletedCount = await prisma.$executeRaw`
    DELETE FROM trip_rooms
    WHERE status IN ('COMPLETED', 'EXPIRED', 'KILLED')
      AND COALESCE(killed_at, completed_at, expires_at) < ${tombstoneCutoff}
  `;

  const releasedCount = await releaseNeverConnected(
    prisma,
    now,
    options.releaseAfterMinutes ?? 10,
    notifier
  );

  return {
    releasedCount,
    expiredCount,
    hardDeletedCount: Number(hardDeletedCount),
  };
}

export interface RoomSweeperHandle {
  runNow: () => Promise<RoomSweepStats>;
  stop: () => void;
}

export function startRoomSweeper(params: {
  getPrisma: () => PrismaClient;
  config: AppConfig;
  notifier?: PurgeRoomNotifier | null;
}): RoomSweeperHandle {
  const { getPrisma, config, notifier = null } = params;
  const intervalMs = config.tripPolicy.room.expiry_sweep_interval_sec * 1000;
  const tombstoneHours = config.tripPolicy.room.ended_room_tombstone_hours;

  let running = false;
  const runNow = async (): Promise<RoomSweepStats> => {
    if (running) return { expiredCount: 0, hardDeletedCount: 0, releasedCount: 0 };
    running = true;
    try {
      return await runRoomSweepOnce({
        getPrisma,
        tombstoneHours,
        notifier,
        releaseAfterMinutes: config.tripPolicy.room.never_connected_release_minutes,
      });
    } finally {
      running = false;
    }
  };

  // Run one safe sweep pass on boot (never crash boot on transient DB unavailability).
  void runNow().catch((err: unknown) => {
    logger.warn(
      { event: "room_sweeper_error", errorName: err instanceof Error ? err.name : "UnknownError" },
      "Initial room sweep failed"
    );
  });

  const timer = setInterval(() => {
    void runNow().catch((err: unknown) => {
      logger.warn(
        { event: "room_sweeper_error", errorName: err instanceof Error ? err.name : "UnknownError" },
        "Scheduled room sweep failed"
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
