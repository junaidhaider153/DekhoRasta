# AGENTS.md — DekhoRasta (formerly RastaLive) Engineering Constitution

Always-on rules for every AI coding agent (Google Antigravity, Claude Code, Cursor, Codex) and human contributor. Intentionally has NO YAML frontmatter so Antigravity loads it globally; keep under 24 KB. Phase prompts live in `.agents/skills/<name>/SKILL.md` (invoke `/bootstrap`, `/phase-0-geosync-poc`, `/phase-1-web-mvp`, ...).

**DekhoRasta** *(internal workspace packages remain `@rastalive/*` per ADR-027; all user-facing UI, metadata, and copy MUST use `DekhoRasta`)* = ephemeral, map-native multi-user live convoy, co-pilot guiding (`GUIDE_ME`), and trip-safety (`SAFE_TRIP`) coordination platform. One temporary trip room per journey; zero permanent GPS history; zero 24/7 surveillance.

## 0. Read Order & Conflict Precedence

Read before modifying code:
`AGENTS.md` -> `.agents/rules/*.md` -> `configs/*.yaml` -> phase-specific sections of `docs/TRD.md`, `docs/TDD.md`, `docs/SRS.md`, and `docs/API_DOCUMENTATION.md`.

Work **one ticket at a time** from `docs/DEVELOPMENT_PLAN.md`. Present a brief plan and wait for approval before editing across multiple packages. Never install unapproved dependencies or silently widen MVP scope.

**Conflict Precedence (higher always wins; fix drift via `node scripts/check_consistency.mjs`):**
1. `AGENTS.md` + `.agents/rules/*.md` (non-negotiable privacy, anti-stalking, foreground-vs-native honesty, and delivery-semantics invariants)
2. `configs/trip_policy.yaml`, `configs/geospatial.yaml`, `configs/agent.yaml` (single executable source of truth for TTLs, rate limits, GPS thresholds, and Phase 4 AI agent flags)
3. `database/prisma/schema.prisma`, `database/sql/001_postgis_and_invariants.sql`, `packages/contracts/src/*.ts` (authoritative data & wire contracts)
4. `docs/TRD.md`, `docs/TDD.md`, `docs/API_DOCUMENTATION.md`, `docs/DATABASE_SCHEMA.md` (architecture & interface specs)
5. `docs/SRS.md`, `docs/PRD.md`, `docs/ROADMAP.md`, `docs/DEVELOPMENT_PLAN.md` (requirements & delivery schedule)

**Solo developer:** ship the launch MVP (`T0.0`–`T1.11`) first: `CONVOY` (T1.10), then `GUIDE_ME` (T1.11). Client behaviour is specified in `docs/CLIENT_SPEC.md`.

## 1. Non-Negotiable Architecture, Safety & Privacy Invariants

1. **Foreground vs. Native Honesty (ADR-001):**
   - Mobile browsers (`Android Chrome`, `iOS Safari`) throttle/suspend `navigator.geolocation.watchPosition()` when a tab is hidden or the screen locks, and release Screen Wake Lock automatically on hide.
   - NEVER market Phase 1 web-only tracking as locked-screen / pocket-safe women's safety protection.
   - Full `SAFE_TRIP` background tracking is strictly gated behind Phase 2 (`apps/mobile-sender` using Expo `expo-location` + `expo-task-manager` + Android Foreground Service + iOS Always permission).
2. **Anti-Bloat Product Boundary (ADR-003):**
   - Do NOT build general chat rooms, multi-photo chat feeds, permanent location timelines, always-on group voice calls, custom turn-by-turn voice navigation, social profiles, or a stranger carpool marketplace.
   - All in-trip communication is map-native: structured **Road Flares** (`CHAI`, `FUEL`, `PUNCTURE`, `TRAFFIC`, `WAIT_UP`, `REACHED`, `EMERGENCY`) and temporary **Guide-Me Pins** (max 3 active, `<= 40` chars).
3. **Server-Authoritative Realtime Path (ADR-005):**
   - Use **Node.js + Express 5 + Socket.IO 4.8.x** as a modular monolith. Do NOT use full-mesh WebRTC for location distribution in MVP.
   - Derive `participantId`, `roomId`, and `role` strictly from verified server-issued session JWTs — NEVER trust client-supplied identity or role fields.
4. **Different Delivery Semantics for Location vs. Flares (CRITICAL):**
   - **GPS locations** use **latest-value semantics** (UPSERT single rolling row in `live_locations`; never replay stale queued GPS fixes as current after reconnect).
   - **Road Flares, Guide-Me Pins, and Safety Alerts** use **durable event semantics** (persist to PostgreSQL BEFORE acknowledging acceptance, stable UUID `eventId`, idempotency key, and recovery via `trip:resync`; `event_receipts` arrive after launch).
   - Send GPS with `socket.volatile.emit`; never enable Socket.IO connection state recovery. Heartbeats never refresh `capturedAt` (ADR-021/022).
5. **Ephemeral Privacy & Anti-Stalking (ADR-006, ADR-007):**
   - **Latest-location-only storage by default:** NEVER create a historical GPS breadcrumb table for consumer ephemeral rooms.
   - **`SAFE_TRIP` Short-Code Ban:** Enforced at BOTH API and PostgreSQL `CHECK` constraint (`mode <> 'SAFE_TRIP' OR short_code IS NULL`). `SAFE_TRIP` uses **192-bit cryptographic invite tokens** stored as HMAC-SHA256 digests (individually revocable per guardian).
   - **Viewer Transparency:** Travelers always see the server-verified live viewer count/list.
   - **Kill Room:** Atomically marks room `KILLED`, revokes invites/sessions, disconnects sockets, deletes `live_locations`/flares/waypoints, and broadcasts terminal `trip:killed`. (Always document DB backup/WAL caveats honestly; never claim a single SQL DELETE erases historical backups.)
6. **Honest Safety & Geospatial Language (ADR-010):**
   - Treat automated off-route (`>500m` for `>45s`) and stop (`<40m` for `>5min`) triggers strictly as **advisory anomalies** ("Check in with traveler"), NEVER as confirmed emergencies.
   - Never label direct Haversine distance as road distance. Never infer dead battery solely from a lost connection.
   - Emergency shortcuts (Pakistan `15`, `1122`, `130`) are user-initiated `tel:` helpers, NOT certified emergency dispatch.
   - Never publish battery drain, latency, or capacity claims without field measurements recorded in `reports/`.
7. **Zero Raw Coordinates or Secrets in Logs:**
   - Never log exact `lat`/`lng` coordinates, raw invite tokens, HMAC secrets, or session JWTs in application logs or `room_audit_events`.
8. **AI Agent Strictly Post-MVP & Non-Autonomous (ADR-014):**
   - `configs/agent.yaml` MUST keep `post_mvp_copilot_agent.enabled: false` through Phases 0–3.
   - Even in Phase 4, AI tools NEVER auto-trigger emergency calls, auto-kill rooms, or fabricate coordinates/ETAs.
9. **Prisma 7 & PostGIS Discipline (ADR-011, ADR-012):**
   - Pin `prisma ~7.10.1`, `@prisma/client ~7.10.1`, `@prisma/adapter-pg ~7.10.1` (Prisma 8 is RC on npm `latest` as of Dec 2026 — do NOT install unpinned `prisma`).
   - Connection URL lives in `/prisma.config.ts` (NEVER in `database/prisma/schema.prisma`).
   - Do NOT mount `database/sql` into Postgres `docker-entrypoint-initdb.d`. Embed PostGIS extension, spatial indexes, and security `CHECK`/partial unique indexes via `pnpm db:init`.
10. **Strict TypeScript & Shared Contracts:**
    - `strict: true`, `noUncheckedIndexedAccess: true`, zero `any`. Validate 100% of REST bodies and Socket.IO payloads at runtime via Zod 4 schemas from `@rastalive/contracts`.
11. **Membership & URLs (ADR-015/016):** invite tokens only in URL fragments; role derived from the invite, never requested above `TRAVELER`/`VIEWER`; removal rotates credentials and returns `rotatedInvite` to the creator; `SAFE_TRIP` not creatable before Phase 2.
12. **Purge & Data Access (ADR-017/019):** kill, complete, and expiry share one `purgeRoom()`; guard location UPSERTs on BOTH active/unexpired room AND `JOINED` participant status; keep RLS enabled on all tables.

13. **Solo-Dev Speed Rules:** smallest change that meets the ticket's "Done when"; no new abstraction, dependency or config unless the ticket needs it; if a fix fails twice, stop and report instead of trying a third variation.

## 2. Verified Tech Stack Baseline (22 December 2026)

| Layer | Pinned Standard | Notes |
| :--- | :--- | :--- |
| Runtime | Node.js `>=24.11.0 <27.0.0` (`.nvmrc`: `24`) | Node 24 is Maintenance LTS (supported through Apr 2028); 24.11 floor is a project choice |
| Package Manager | pnpm 10 (`packageManager` field) | `apps/web`, `apps/api`, `apps/mobile-sender` (P2), `packages/contracts` |
| Web Frontend | Next.js `>=16.5.3` + React 19 + Tailwind CSS | Client components for map/GPS/Socket.IO; `16.5.3` latest LTS Dec 2026 |
| Mapping | MapLibre GL JS `^6.23.0` used directly (WebGL2; worker URL per `CLIENT_SPEC.md`) | Configurable vector tiles (OpenFreeMap trial + fallback); Google Maps deep-link |
| Backend API | Express `5.x` (`>=5.2.1`) + TypeScript `~5.9.0` | Modular monolith; native async error handling; Zod param validation |
| Realtime | Socket.IO `^4.8.4` | Server-authoritative rooms, snapshots, durable flares |
| Database | PostgreSQL 16 + PostGIS 3.4 + Prisma `~7.10.1` | `@prisma/adapter-pg ~7.10.1` + `pg`; PostGIS `geography(Point, 4326)` |
| Validation | Zod `^4.6.0` (`@rastalive/contracts`) | Single source of truth for REST DTOs & Socket.IO event maps |
| Native Sender (P2) | Expo / React Native (`expo-location`, `expo-task-manager`) | Dev build required (NOT Expo Go); Android Foreground Svc + iOS Always |
| Testing | Vitest, Supertest, Playwright, Node bots | Geo unit, Postgres/PostGIS integration, mocked-GPS E2E, `scripts/fake_drivers.mjs` load |

## 3. Quality Gate (Run Before Every Commit)

```bash
pnpm run gate
# Expands to:
# 1. node scripts/check_consistency.mjs
# 2. pnpm run lint
# 3. pnpm run typecheck
# 4. pnpm run test:unit
```

Never mark a ticket complete while `pnpm run gate` fails. Commit format: `type(scope): summary [T#.#]` (e.g., `feat(api): enforce safe-trip token and kill-room purge [T1.3]`).
