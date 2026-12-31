# Database Schema & Entity-Relationship Diagram (ERD) — RastaLive

**Document Version:** 1.3 | **Date:** 2026-12-22  
**Authoritative Schema Files:** `database/prisma/schema.prisma`, `database/sql/001_postgis_and_invariants.sql`, `prisma.config.ts`

---

## 1. Storage Architecture Rationale

* **Engine:** PostgreSQL 16 + PostGIS 3.4 (`postgis/postgis:16-3.4-alpine` locally; managed PostGIS-enabled Postgres in staging/prod).
* **Why PostgreSQL + PostGIS:**
  1. Strong transactional integrity for atomic **Kill Room** revocation and purge.
  2. Native database-level anti-stalking enforcement via `CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL)` and partial unique active short-code indexing.
  3. Built-in geodesic corridor distance (`ST_Distance(point::geography, route::geography)`) for Phase 2 `SAFE_TRIP` anomaly detection without external paid geo APIs.
  4. Ephemeral privacy by schema: `live_locations` uses `participant_id` as Primary Key (`UPSERT` latest row only) — there is intentionally **NO `location_history` table** (ADR-006).

---

## 2. Entity-Relationship Diagram (ERD)

```mermaid
erDiagram
    trip_rooms ||--o{ trip_participants : "has_members"
    trip_rooms ||--o{ trip_invites : "authorizes_via"
    trip_participants ||--o{ trip_invites : "issues"
    trip_rooms ||--o{ live_locations : "tracks_latest"
    trip_participants ||--o| live_locations : "has_single_latest_fix"
    trip_rooms ||--o{ road_flares : "broadcasts"
    trip_participants ||--o{ road_flares : "triggers"
    trip_rooms ||--o{ guide_waypoints : "displays"
    trip_participants ||--o{ guide_waypoints : "drops"
    trip_rooms ||--o{ safety_alerts : "flags"
    trip_participants ||--o{ safety_alerts : "concerns"
    trip_participants ||--o{ event_receipts : "acknowledges"
    trip_rooms ||--o{ room_audit_events : "logs_security"

    trip_rooms {
        uuid id PK
        enum mode "CONVOY|GUIDE_ME|SAFE_TRIP"
        varchar title
        varchar short_code "NULL for SAFE_TRIP (CHECK)"
        enum status "CREATED|ACTIVE|ALERTED|COMPLETED|EXPIRED|KILLED"
        uuid creator_participant_id
        varchar destination_label
        float destination_lat
        float destination_lng
        jsonb route_geojson
        boolean ai_copilot_enabled "false in Phases 0-3"
        int version
        timestamptz expires_at
        timestamptz killed_at
    }

    trip_participants {
        uuid id PK
        uuid room_id FK
        varchar display_name
        enum role "CREATOR|TRAVELER|GUIDE|VIEWER|GUARDIAN"
        enum vehicle_type
        varchar vehicle_info
        enum status "JOINED|LEFT|REMOVED"
        uuid invite_id FK "nullable"
        boolean is_online
        timestamptz last_seen_at
    }

    trip_invites {
        uuid id PK
        uuid room_id FK
        enum purpose "GENERAL_JOIN|GUIDE_JOIN|SAFE_TRIP_GUARDIAN"
        varchar label
        varchar token_digest UK "HMAC-SHA256 only"
        uuid issued_by_id FK
        int use_limit
        int use_count
        timestamptz expires_at
        timestamptz revoked_at
    }

    live_locations {
        uuid participant_id PK,FK "1 rolling row per sender"
        uuid room_id FK
        float lat
        float lng
        geography geom "Point, 4326 (PostGIS GIST)"
        float accuracy_m
        float speed_mps
        float heading_deg
        int battery_pct "nullable"
        int sequence
        timestamptz captured_at
        timestamptz received_at
    }

    road_flares {
        uuid id PK
        uuid room_id FK
        uuid participant_id FK
        varchar idempotency_key
        enum flare_type "CHAI|FUEL|PUNCTURE|TRAFFIC|WAIT_UP|REACHED|EMERGENCY"
        float lat
        float lng
        varchar note
        enum status "ACTIVE|RESOLVED|EXPIRED"
        timestamptz expires_at
    }

    guide_waypoints {
        uuid id PK
        uuid room_id FK
        uuid created_by_id FK
        varchar idempotency_key "unique per creator"
        varchar label "max 40 chars"
        float lat
        float lng
        boolean active
        timestamptz expires_at
    }

    safety_alerts {
        uuid id PK
        uuid room_id FK
        uuid participant_id FK
        enum alert_type "OFF_ROUTE|UNPLANNED_STOP|LOW_BATTERY|SIGNAL_LOST|MANUAL_EMERGENCY"
        enum status "OPEN|ACKNOWLEDGED|RESOLVED|DISMISSED"
        jsonb detail
        timestamptz created_at
        timestamptz acknowledged_at
    }

    event_receipts {
        uuid event_id PK
        uuid participant_id PK,FK
        timestamptz delivered_at
        timestamptz acknowledged_at
    }

    room_audit_events {
        uuid id PK
        uuid room_id FK
        uuid actor_id
        varchar action
        jsonb metadata_redacted "ZERO coordinates or secrets"
        timestamptz created_at
    }
```

---

## 3. Mandatory PostGIS & Anti-Stalking SQL Constraints

Prisma 7 PSL cannot natively express PostgreSQL `CHECK` constraints, `CREATE EXTENSION postgis`, or partial unique indexes (`WHERE ...`). `database/sql/001_postgis_and_invariants.sql` is embedded automatically into the initial Prisma migration by `pnpm db:init`:

```sql
-- Pre-Schema: Enable PostGIS before creating geography(Point, 4326) columns
CREATE EXTENSION IF NOT EXISTS postgis;

-- Post-Schema 1: Hard Anti-Stalking Ban on SAFE_TRIP short codes (ADR-007)
ALTER TABLE trip_rooms
  ADD CONSTRAINT chk_safe_trip_no_short_code
  CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL);

-- Post-Schema 2: Active short codes unique while room is alive; reusable after close
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_trip_short_code
  ON trip_rooms (short_code)
  WHERE short_code IS NOT NULL AND status IN ('CREATED', 'ACTIVE', 'ALERTED');

-- Post-Schema 3: Spatial GIST index on rolling latest coordinates
CREATE INDEX IF NOT EXISTS idx_live_locations_geom_gist
  ON live_locations USING GIST (geom);

-- Post-Schema 4: Coordinate bounds sanity check
ALTER TABLE live_locations
  ADD CONSTRAINT chk_live_locations_bounds
  CHECK (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180 AND accuracy_m >= 0);
```

---

**Also embedded:** `ENABLE ROW LEVEL SECURITY` on all nine tables, with no policies (ADR-019), and `@@index([participantId])` on `event_receipts` so `purgeRoom()` cleanup stays index-backed. Prisma connects as the table owner and is unaffected. The GIST index is declared in `schema.prisma` too, so later migrations keep it; add an integration test asserting the CHECK, partial unique index and RLS still exist.

---

## 4. Ephemeral Retention Policy & Honest Deletion Caveat

| Table | Active Retention | Purge Trigger |
| :--- | :--- | :--- |
| `live_locations` | Single rolling latest row ONLY (direct per-update UPSERT; rate-limited 6/10s; zero history table) | Deleted immediately on Kill Room, arrival completion, or TTL expiry |
| `road_flares`, `guide_waypoints` | Short TTL (15m flares; max 3 active pins) | Deleted immediately on Kill Room or TTL expiry |
| `trip_invites`, `trip_participants`, `trip_rooms` | Room lifetime plus a 24h scrubbed tombstone | Revoked and scrubbed on end; hard-deleted 24h later |
| `safety_alerts` | Active room only | Deleted on end (Phase 2 may revisit, `RQ-09`) |
| `room_audit_events` | Security metadata only (ZERO coordinates/secrets) | Retention window per privacy policy |

> **Honest Deletion Disclosure:** "Immediate purge" deletes records from the active application database and revokes all access credentials immediately. Privacy documentation MUST separately disclose PostgreSQL automated backups, point-in-time recovery (WAL) windows, and infrastructure log retention — never claim a single SQL `DELETE` instantaneously erases historical backup snapshots.

---

## 5. Prisma 7 Setup & Migration Procedure

**Required pinned packages in `apps/api/package.json` (`"type": "module"`):**
- `@prisma/client: "~7.10.1"`, `@prisma/adapter-pg: "~7.10.1"`, `pg: "^8.13.0"` (do NOT install unpinned `prisma` while `8.0.0-rc` sits on npm `latest`).

**The initial migration ships in the package** (`database/prisma/migrations/20261222000000_init/`, invariants already embedded). It was applied with `psql` to PostgreSQL 16 + PostGIS 3 and its `CHECK`, partial unique index and guarded UPSERT behaved as designed. `prisma migrate` itself has not been run against it; do that in T1.1 and read any new migration it proposes before accepting.

**One-time local initialization (safe & idempotent via `scripts/init_db.mjs`):**
```bash
docker compose up -d postgres       # Starts postgis/postgis:16-3.4-alpine (NO initdb.d mount!)
pnpm install
pnpm db:init                        # Applies the shipped migration and generates the client
```

**Runtime Prisma 7 Client (`apps/api/src/db/prisma.ts`):**
```ts
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";

export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
});
```

**CI & Production Deployments:** Always run `pnpm db:deploy` (`prisma migrate deploy`), never `migrate dev`.
