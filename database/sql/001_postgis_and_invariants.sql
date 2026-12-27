-- =============================================================================
-- RastaLive Mandatory PostGIS & Security Database Invariants (ADR-006, ADR-007)
-- Embedded into the initial Prisma 7 migration via `pnpm db:init`.
-- Note: PostGIS extension creation must execute BEFORE tables referencing
-- `geography(Point, 4326)` are created (`scripts/embed_invariants.mjs` prepends
-- the extension statement and appends constraints/indexes).
-- =============================================================================

-- [PRE_SCHEMA]
CREATE EXTENSION IF NOT EXISTS postgis;

-- [POST_SCHEMA]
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
