-- ===== RastaLive PostGIS Pre-Schema =====
CREATE EXTENSION IF NOT EXISTS postgis;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "TripMode" AS ENUM ('CONVOY', 'GUIDE_ME', 'SAFE_TRIP');

-- CreateEnum
CREATE TYPE "TripRoomStatus" AS ENUM ('CREATED', 'ACTIVE', 'ALERTED', 'COMPLETED', 'EXPIRED', 'KILLED');

-- CreateEnum
CREATE TYPE "ParticipantRole" AS ENUM ('CREATOR', 'TRAVELER', 'GUIDE', 'VIEWER', 'GUARDIAN');

-- CreateEnum
CREATE TYPE "ParticipantStatus" AS ENUM ('JOINED', 'LEFT', 'REMOVED');

-- CreateEnum
CREATE TYPE "VehicleType" AS ENUM ('CAR', 'BIKE', 'VAN', 'BUS', 'RICKSHAW', 'WALKING', 'OTHER');

-- CreateEnum
CREATE TYPE "InvitePurpose" AS ENUM ('GENERAL_JOIN', 'GUIDE_JOIN', 'SAFE_TRIP_GUARDIAN');

-- CreateEnum
CREATE TYPE "FlareType" AS ENUM ('CHAI', 'FUEL', 'PUNCTURE', 'TRAFFIC', 'WAIT_UP', 'REACHED', 'EMERGENCY');

-- CreateEnum
CREATE TYPE "FlareStatus" AS ENUM ('ACTIVE', 'RESOLVED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "SafetyAlertType" AS ENUM ('OFF_ROUTE', 'UNPLANNED_STOP', 'LOW_BATTERY', 'SIGNAL_LOST', 'MANUAL_EMERGENCY');

-- CreateEnum
CREATE TYPE "SafetyAlertStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED');

-- CreateTable
CREATE TABLE "trip_rooms" (
    "id" UUID NOT NULL,
    "mode" "TripMode" NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "short_code" VARCHAR(12),
    "status" "TripRoomStatus" NOT NULL DEFAULT 'ACTIVE',
    "creator_participant_id" UUID,
    "destination_label" VARCHAR(160),
    "destination_lat" DOUBLE PRECISION,
    "destination_lng" DOUBLE PRECISION,
    "route_geojson" JSONB,
    "ai_copilot_enabled" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),
    "killed_at" TIMESTAMPTZ(6),

    CONSTRAINT "trip_rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_participants" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "display_name" VARCHAR(40) NOT NULL,
    "role" "ParticipantRole" NOT NULL,
    "vehicle_type" "VehicleType" NOT NULL DEFAULT 'CAR',
    "vehicle_info" VARCHAR(40),
    "status" "ParticipantStatus" NOT NULL DEFAULT 'JOINED',
    "is_online" BOOLEAN NOT NULL DEFAULT true,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "left_at" TIMESTAMPTZ(6),
    "invite_id" UUID,

    CONSTRAINT "trip_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_invites" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "purpose" "InvitePurpose" NOT NULL,
    "label" VARCHAR(40),
    "token_digest" VARCHAR(128) NOT NULL,
    "issued_by_id" UUID,
    "use_limit" INTEGER,
    "use_count" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_invites_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "live_locations" (
    "participant_id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "geom" geography(Point, 4326),
    "accuracy_m" DOUBLE PRECISION NOT NULL,
    "speed_mps" DOUBLE PRECISION,
    "heading_deg" DOUBLE PRECISION,
    "battery_pct" INTEGER,
    "sequence" INTEGER NOT NULL,
    "captured_at" TIMESTAMPTZ(6) NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_locations_pkey" PRIMARY KEY ("participant_id")
);

-- CreateTable
CREATE TABLE "road_flares" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "participant_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(64) NOT NULL,
    "flare_type" "FlareType" NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "note" VARCHAR(80),
    "status" "FlareStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "resolved_at" TIMESTAMPTZ(6),

    CONSTRAINT "road_flares_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guide_waypoints" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "created_by_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(64) NOT NULL,
    "label" VARCHAR(40) NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "guide_waypoints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "safety_alerts" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "participant_id" UUID NOT NULL,
    "alert_type" "SafetyAlertType" NOT NULL,
    "status" "SafetyAlertStatus" NOT NULL DEFAULT 'OPEN',
    "detail" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acknowledged_at" TIMESTAMPTZ(6),
    "resolved_at" TIMESTAMPTZ(6),

    CONSTRAINT "safety_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "event_receipts" (
    "event_id" UUID NOT NULL,
    "participant_id" UUID NOT NULL,
    "delivered_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acknowledged_at" TIMESTAMPTZ(6),

    CONSTRAINT "event_receipts_pkey" PRIMARY KEY ("event_id","participant_id")
);

-- CreateTable
CREATE TABLE "room_audit_events" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "actor_id" UUID,
    "action" VARCHAR(64) NOT NULL,
    "metadata_redacted" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trip_rooms_status_expires_at_idx" ON "trip_rooms"("status", "expires_at");

-- CreateIndex
CREATE INDEX "trip_participants_room_id_status_idx" ON "trip_participants"("room_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "trip_invites_token_digest_key" ON "trip_invites"("token_digest");

-- CreateIndex
CREATE INDEX "trip_invites_room_id_revoked_at_idx" ON "trip_invites"("room_id", "revoked_at");

-- CreateIndex
CREATE INDEX "live_locations_room_id_received_at_idx" ON "live_locations"("room_id", "received_at");

-- CreateIndex
CREATE INDEX "idx_live_locations_geom_gist" ON "live_locations" USING GIST ("geom");

-- CreateIndex
CREATE INDEX "road_flares_room_id_status_expires_at_idx" ON "road_flares"("room_id", "status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "road_flares_participant_id_idempotency_key_key" ON "road_flares"("participant_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "guide_waypoints_room_id_active_expires_at_idx" ON "guide_waypoints"("room_id", "active", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "guide_waypoints_created_by_id_idempotency_key_key" ON "guide_waypoints"("created_by_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "safety_alerts_room_id_status_created_at_idx" ON "safety_alerts"("room_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "event_receipts_participant_id_idx" ON "event_receipts"("participant_id");

-- CreateIndex
CREATE INDEX "room_audit_events_room_id_created_at_idx" ON "room_audit_events"("room_id", "created_at");

-- AddForeignKey
ALTER TABLE "trip_participants" ADD CONSTRAINT "trip_participants_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "trip_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_participants" ADD CONSTRAINT "trip_participants_invite_id_fkey" FOREIGN KEY ("invite_id") REFERENCES "trip_invites"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_invites" ADD CONSTRAINT "trip_invites_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "trip_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_invites" ADD CONSTRAINT "trip_invites_issued_by_id_fkey" FOREIGN KEY ("issued_by_id") REFERENCES "trip_participants"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "live_locations" ADD CONSTRAINT "live_locations_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "trip_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "live_locations" ADD CONSTRAINT "live_locations_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "trip_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "road_flares" ADD CONSTRAINT "road_flares_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "trip_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "road_flares" ADD CONSTRAINT "road_flares_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "trip_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guide_waypoints" ADD CONSTRAINT "guide_waypoints_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "trip_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guide_waypoints" ADD CONSTRAINT "guide_waypoints_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "trip_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "safety_alerts" ADD CONSTRAINT "safety_alerts_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "trip_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "safety_alerts" ADD CONSTRAINT "safety_alerts_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "trip_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_receipts" ADD CONSTRAINT "event_receipts_participant_id_fkey" FOREIGN KEY ("participant_id") REFERENCES "trip_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "room_audit_events" ADD CONSTRAINT "room_audit_events_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "trip_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ===== RastaLive Security & Spatial Invariants =====
-- 1. Hard Anti-Stalking Invariant (ADR-007): SAFE_TRIP rooms may NEVER have a short_code
ALTER TABLE trip_rooms
  DROP CONSTRAINT IF EXISTS chk_safe_trip_no_short_code;

ALTER TABLE trip_rooms
  ADD CONSTRAINT chk_safe_trip_no_short_code
  CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL);

-- 2. Active Short-Code Uniqueness (reusable once previous room is COMPLETED/EXPIRED/KILLED)
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_trip_short_code
  ON trip_rooms (short_code)
  WHERE short_code IS NOT NULL AND status IN ('CREATED', 'ACTIVE', 'ALERTED');

-- 3. Spatial GIST index `idx_live_locations_geom_gist` is declared directly in `schema.prisma`
--    so subsequent Prisma migrations never drop it; kept idempotent here as a safety backstop.
CREATE INDEX IF NOT EXISTS idx_live_locations_geom_gist
  ON live_locations USING GIST (geom);

-- 4. Coordinate bounds sanity constraint
ALTER TABLE live_locations
  DROP CONSTRAINT IF EXISTS chk_live_locations_bounds;

ALTER TABLE live_locations
  ADD CONSTRAINT chk_live_locations_bounds
  CHECK (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180 AND accuracy_m >= 0);

-- 5. Deny-by-default Row Level Security (ADR-019). Managed Postgres (e.g. Supabase) can expose
--    `public` tables over an HTTP Data API. With RLS on and no policies, only the table owner
--    (the role Prisma connects with) can read or write rows.
ALTER TABLE trip_rooms        ENABLE ROW LEVEL SECURITY;
ALTER TABLE trip_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE trip_invites      ENABLE ROW LEVEL SECURITY;
ALTER TABLE live_locations    ENABLE ROW LEVEL SECURITY;
ALTER TABLE road_flares       ENABLE ROW LEVEL SECURITY;
ALTER TABLE guide_waypoints   ENABLE ROW LEVEL SECURITY;
ALTER TABLE safety_alerts     ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_receipts    ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_audit_events ENABLE ROW LEVEL SECURITY;
