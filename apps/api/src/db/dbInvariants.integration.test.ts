import crypto from "node:crypto";
import dotenv from "dotenv";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import {
  checkDatabaseReadiness,
  closeDatabaseClient,
  getPgPool,
  getPrismaClient,
} from "./prisma";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../.env") });

const EXPECTED_RLS_TABLES = [
  "trip_rooms",
  "trip_participants",
  "trip_invites",
  "live_locations",
  "road_flares",
  "guide_waypoints",
  "safety_alerts",
  "push_subscriptions",
  "event_receipts",
  "room_audit_events",
] as const;

function randomShortCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i += 1) {
    const b = bytes[i] ?? 0;
    out += alphabet[b % alphabet.length];
  }
  return out;
}

describe("PostgreSQL + PostGIS schema and security invariants (T1.1)", () => {
  const createdRoomIds: string[] = [];

  afterEach(async () => {
    if (createdRoomIds.length === 0) return;
    const ids = createdRoomIds.splice(0, createdRoomIds.length);
    const pool = getPgPool();
    await pool.query("DELETE FROM trip_rooms WHERE id = ANY($1::uuid[])", [ids]);
  });

  afterAll(async () => {
    await closeDatabaseClient();
  });

  it("verifies live DB + PostGIS connectivity via checkDatabaseReadiness and GET /health/ready", async () => {
    const readiness = await checkDatabaseReadiness();
    expect(readiness).toEqual({ ready: true, postgis: true });

    const app = createApp({ corsOrigin: "http://localhost:3000" });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const addr = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${addr.port}/health/ready`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; database: string; postgis: string };
      expect(body.status).toBe("ready");
      expect(body.database).toBe("ok");
      expect(body.postgis).toBe("ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Confirm PostGIS geography distance function works natively.
    const pool = getPgPool();
    const distRes = await pool.query<{ dist_m: number }>(
      `SELECT ST_Distance(
         ST_SetSRID(ST_MakePoint(74.3587, 31.5204), 4326)::geography,
         ST_SetSRID(ST_MakePoint(74.3687, 31.5204), 4326)::geography
       ) AS dist_m`
    );
    const distM = Number(distRes.rows[0]?.dist_m ?? 0);
    expect(distM).toBeGreaterThan(900);
    expect(distM).toBeLessThan(1000);
  });

  it("enforces chk_safe_trip_no_short_code (SQLSTATE 23514) while allowing SAFE_TRIP with NULL short_code", async () => {
    const pool = getPgPool();
    const forbiddenId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

    let caughtCode: string | undefined;
    let caughtConstraint: string | undefined;
    try {
      await pool.query(
        `INSERT INTO trip_rooms (id, mode, title, short_code, status, expires_at)
         VALUES ($1, 'SAFE_TRIP', 'Forbidden Short Code', $2, 'ACTIVE', $3)`,
        [forbiddenId, randomShortCode(), expiresAt]
      );
      createdRoomIds.push(forbiddenId);
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      caughtCode = pgErr.code;
      caughtConstraint = pgErr.constraint;
    }

    expect(caughtCode).toBe("23514");
    expect(caughtConstraint).toBe("chk_safe_trip_no_short_code");

    // SAFE_TRIP with NULL short_code must succeed via Prisma 7 client.
    const prisma = getPrismaClient();
    const validSafeRoom = await prisma.tripRoom.create({
      data: {
        mode: "SAFE_TRIP",
        title: "Valid Safe Trip",
        shortCode: null,
        status: "ACTIVE",
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      },
    });
    createdRoomIds.push(validSafeRoom.id);
    expect(validSafeRoom.shortCode).toBeNull();
  });

  it("enforces uq_active_trip_short_code on active rooms and allows reuse after room closes", async () => {
    const pool = getPgPool();
    const prisma = getPrismaClient();
    const code = randomShortCode();
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);

    const room1 = await prisma.tripRoom.create({
      data: {
        mode: "CONVOY",
        title: "Active Convoy 1",
        shortCode: code,
        status: "ACTIVE",
        expiresAt,
      },
    });
    createdRoomIds.push(room1.id);

    // Second ACTIVE room with same shortCode must fail with unique_violation (23505).
    const dupId = crypto.randomUUID();
    let dupCode: string | undefined;
    let dupConstraint: string | undefined;
    try {
      await pool.query(
        `INSERT INTO trip_rooms (id, mode, title, short_code, status, expires_at)
         VALUES ($1, 'CONVOY', 'Duplicate Active Convoy', $2, 'ACTIVE', $3)`,
        [dupId, code, expiresAt.toISOString()]
      );
      createdRoomIds.push(dupId);
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      dupCode = pgErr.code;
      dupConstraint = pgErr.constraint;
    }

    expect(dupCode).toBe("23505");
    expect(dupConstraint).toBe("uq_active_trip_short_code");

    // Closing room1 allows a new ACTIVE room to reuse the short code.
    await prisma.tripRoom.update({
      where: { id: room1.id },
      data: { status: "COMPLETED", completedAt: new Date() },
    });

    const room2 = await prisma.tripRoom.create({
      data: {
        mode: "CONVOY",
        title: "Reused Short Code Convoy",
        shortCode: code,
        status: "ACTIVE",
        expiresAt,
      },
    });
    createdRoomIds.push(room2.id);
    expect(room2.shortCode).toBe(code);
  });

  it("verifies idx_live_locations_geom_gist exists and chk_live_locations_bounds rejects invalid coordinates", async () => {
    const pool = getPgPool();
    const prisma = getPrismaClient();

    const idxRes = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'live_locations'
         AND indexname = 'idx_live_locations_geom_gist'`
    );
    expect(idxRes.rows).toHaveLength(1);
    expect(idxRes.rows[0]?.indexdef.toLowerCase()).toContain("using gist");

    const room = await prisma.tripRoom.create({
      data: {
        mode: "CONVOY",
        title: "Bounds Test Convoy",
        shortCode: randomShortCode(),
        status: "ACTIVE",
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      },
    });
    createdRoomIds.push(room.id);

    const participant = await prisma.tripParticipant.create({
      data: {
        roomId: room.id,
        displayName: "BoundsTester",
        role: "CREATOR",
        vehicleType: "CAR",
      },
    });

    // Valid PostGIS geography insert succeeds.
    await pool.query(
      `INSERT INTO live_locations (participant_id, room_id, lat, lng, geom, accuracy_m, sequence, captured_at)
       VALUES ($1, $2, 31.5204, 74.3587, ST_SetSRID(ST_MakePoint(74.3587, 31.5204), 4326)::geography, 12.5, 1, NOW())`,
      [participant.id, room.id]
    );

    // Out-of-range latitude (95) must fail with chk_live_locations_bounds (23514).
    let latErrCode: string | undefined;
    let latErrConstraint: string | undefined;
    try {
      await pool.query(
        `UPDATE live_locations SET lat = 95 WHERE participant_id = $1`,
        [participant.id]
      );
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      latErrCode = pgErr.code;
      latErrConstraint = pgErr.constraint;
    }
    expect(latErrCode).toBe("23514");
    expect(latErrConstraint).toBe("chk_live_locations_bounds");

    // Negative accuracy (-5) must also fail with chk_live_locations_bounds (23514).
    let accErrCode: string | undefined;
    let accErrConstraint: string | undefined;
    try {
      await pool.query(
        `UPDATE live_locations SET accuracy_m = -5 WHERE participant_id = $1`,
        [participant.id]
      );
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      accErrCode = pgErr.code;
      accErrConstraint = pgErr.constraint;
    }
    expect(accErrCode).toBe("23514");
    expect(accErrConstraint).toBe("chk_live_locations_bounds");
  });

  it("verifies deny-by-default Row Level Security is enabled on all 10 tables", async () => {
    const pool = getPgPool();

    const rlsRes = await pool.query<{ tablename: string; rowsecurity: boolean }>(
      `SELECT tablename, rowsecurity
       FROM pg_tables
       WHERE schemaname = 'public'
         AND tablename = ANY($1::text[])
       ORDER BY tablename`,
      [Array.from(EXPECTED_RLS_TABLES)]
    );

    expect(rlsRes.rows).toHaveLength(EXPECTED_RLS_TABLES.length);
    for (const row of rlsRes.rows) {
      expect(row.rowsecurity).toBe(true);
    }

    // Confirm zero permissive RLS policies exist on these 9 tables (deny-by-default per ADR-019).
    const polRes = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM pg_policies
       WHERE schemaname = 'public'
         AND tablename = ANY($1::text[])`,
      [Array.from(EXPECTED_RLS_TABLES)]
    );
    expect(Number(polRes.rows[0]?.count ?? -1)).toBe(0);
  });
});
