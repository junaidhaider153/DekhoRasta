import type { AppConfig } from "../../config";
import type { PrismaClient } from "../../generated/prisma/client";
import { logger } from "../../lib/logger";
import { purgeRoom, type PurgeRoomNotifier } from "./purgeRoom";

const ACTIVE_ROOM_STATUSES = ["CREATED", "ACTIVE", "ALERTED"] as const;
const MAX_EXPIRE_BATCH = 50;

export interface RoomSweepStats {
  expiredCount: number;
  hardDeletedCount: number;
}

export interface RoomSweepOptions {
  getPrisma: () => PrismaClient;
  tombstoneHours: number;
  notifier?: PurgeRoomNotifier | null;
  now?: () => Date;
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

  return {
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
    if (running) return { expiredCount: 0, hardDeletedCount: 0 };
    running = true;
    try {
      return await runRoomSweepOnce({ getPrisma, tombstoneHours, notifier });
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
