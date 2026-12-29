# DekhoRasta Phase 1 Pre-Deploy Verification & Audits (`reports/phase1_t19_audits_and_e2e.md`)

**Date:** 2026-12-29 | **Ticket:** T1.9 | **Scope:** Launch MVP Release 0.1 (`CONVOY` mode)  
**Privacy Note:** Synthetic test coordinates only; zero PII, zero real user locations, zero secrets.

---

## 1. Playwright Mocked-GPS E2E Verification (`tests/e2e/convoy.spec.ts`)

Executed with `@playwright/test` (`Chromium` headless) against live local `@rastalive/api` (`:4000`), `@rastalive/web` (`:3000`, production build), and hosted Supabase PostGIS (`ap-southeast-1`):

| Test Case | Coverage | Result |
| :--- | :--- | :---: |
| `/privacy` branding & guarantees | Loads `/privacy`, verifies `DekhoRasta` title/copy, single rolling position, 24h tombstone cleanup, Kill Room erasure, and foreground-only GPS disclosure | **PASS** (`431 ms`) |
| Full `CONVOY` 2-browser lifecycle | Context A (Creator) creates room on `/` -> copies `#t=` invite URL & 6-char code -> Context B (Traveler) opens `/join#t=<token>` -> verifies `#t=` immediately stripped from URL -> previews, consents, joins -> both grant mocked GPS (`~1.0 km` apart) and tap **Share My Location** -> verifies foreground banner, live MapLibre markers, participant strip `LIVE` badges, `1.0 km direct` Haversine distance, and `2` rows in Postgres `live_locations` -> Creator drops `Chai Stop` Road Flare -> Traveler sees active flare banner -> Creator resolves -> Creator runs 2-step **Kill Room** -> both clients clear `localStorage`, show `"Room Killed — Location Data Erased"`, and Postgres `live_locations` verified as `0` rows (test tombstone cleaned in `afterAll`) | **PASS** (`16.3 s`) |

---

## 2. `/audit-security-privacy` Verdict (5 / 5 PASS)

Audited across `apps/api/`, `apps/web/`, `database/`, and `packages/contracts/` against `AGENTS.md` and `.agents/skills/audit-security-privacy/SKILL.md`:

| # | Check | Status | Evidence |
| :--- | :--- | :---: | :--- |
| 1 | `SAFE_TRIP` short-code ban in BOTH API validation AND PostgreSQL `CHECK` | **PASS** | `apps/api/src/config/index.ts` rejects `SAFE_TRIP` in `short_code_allowed_modes`; `tripRoomService.ts` returns `403 MODE_NOT_AVAILABLE` / `403 SHORT_CODE_FORBIDDEN`; `migration.sql` enforces `chk_safe_trip_no_short_code CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL)` (verified by `dbInvariants.integration.test.ts` SQLSTATE `23514`). |
| 2 | Raw invite tokens never stored in DB or logged (HMAC-SHA256 digests only) | **PASS** | 192-bit (`24`-byte) tokens stored solely as keyed HMAC-SHA256 digests in `trip_invites.token_digest`; plaintext returned once in fragment-only `#t=` URL; `/join` strips fragment immediately via `history.replaceState`. |
| 3 | Cross-room isolation (`403` on Room B REST & Socket.IO before DB room lookup) | **PASS** | `authSession.ts` and `realtimeGateway.ts` compare verified HS256 JWT `claims.roomId` against target room ID before querying Postgres; verified across `tripRoomRoutes`, `realtimeGateway`, `purgeRoom`, and `membership` integration suites. |
| 4 | Atomic Kill Room revokes invites, disconnects sockets, deletes `live_locations`/`road_flares`/`guide_waypoints`, blocks reconnects | **PASS** | Unified `purgeRoom()` acquires `SELECT ... FOR UPDATE`, deletes `live_locations`, `road_flares`, `guide_waypoints`, `safety_alerts`, `event_receipts`, revokes invites, clears `short_code`, broadcasts `trip:killed`, and disconnects sockets; verified by T1.6 concurrent UPSERT-vs-purge race test (`0` rows), T1.9 Playwright E2E (`0` rows), and T1.9 15-sender load test (`0` rows). |
| 5 | No `location_history` table & zero logging of `lat`, `lng`, invite tokens, or bearer tokens | **PASS** | No `location_history` table in `database/prisma/schema.prisma` or migrations; deny-by-default RLS enabled on all 9 tables; `helmet` + policy-driven `express-rate-limit` + global short-code circuit breaker wired; zero raw `console.*` calls in `apps/api/src`; redacted `pino` logger (`logger.ts`) verified by automated leak-capture test (`logger.test.ts`). |

---

## 3. `/audit-geospatial` Verdict (6 / 6 PASS)

Audited across `apps/api/`, `apps/web/`, `configs/geospatial.yaml`, and `packages/contracts/` against `.agents/skills/audit-geospatial/SKILL.md`:

| # | Check | Status | Evidence |
| :--- | :--- | :---: | :--- |
| 1 | `location:update` uses UPSERT latest-value semantics and NEVER replays stale queued GPS on reconnect | **PASS** | `locationService.ts` uses single-row `ON CONFLICT (participant_id) DO UPDATE` guarded by `FOR SHARE OF r, p`; Socket.IO `connectionStateRecovery` is explicitly disabled; `trip:resync` returns current snapshot only. |
| 2 | `roadflare:create` persists to PostgreSQL BEFORE acknowledging `ACCEPTED`, uses UUID idempotency, reconciles missed flares on `trip:resync` | **PASS** | `flareService.ts` inserts inside a `FOR SHARE OF r, p` transaction before callback ack or room broadcast, deduplicates `(participantId, idempotencyKey)` retries, and `trip:state`/`trip:resync` hydrates all active unresolved/unexpired flares (`flare.integration.test.ts`). |
| 3 | Client enforces `50m`/`80m` accuracy handling, suppresses heading arrows `< 1.5 m/s`, displays `LIVE`/`WEAK_SIGNAL`/`STALE` + exact `lastSeenAt` | **PASS** | `geoTracker.ts` & `locationService.ts` enforce `classifyAccuracy` (`50m`/`80m`/`500m`); `mapHelpers.ts` suppresses heading arrows `< 1.5 m/s` (`shouldShowHeading`); `trip/[roomId]/page.tsx` displays `LIVE`/`WEAK_SIGNAL`/`STALE` badges + exact `lastSeenAt` timestamp (audit polish applied in T1.9). |
| 4 | Haversine calculations labeled `"Direct distance"` (not road distance); no routing proxy calls per GPS tick | **PASS** | `mapHelpers.ts` (`formatDirectDistance` -> `m direct` / `km direct`) and `trip/[roomId]/page.tsx` explicitly label `"Direct distance"`; zero routing API calls on GPS ticks; Google Maps directions are explicit 1-tap external deep links with pause confirmation. |
| 5 | Location uses `socket.volatile.emit`, heartbeats preserve old `capturedAt`, fix `> 60s` shows `GPS not updating` | **PASS** | `geoTracker.ts` & `fake_drivers.mjs` emit exclusively via `socket.volatile.emit`; stationary & `> 80m` heartbeats send `heartbeatOnly: true` preserving original `capturedAt` in Postgres and client state; `computeDualAges` with `serverOffset` flags `> 60s` as `GPS not updating`. |
| 6 | Phase 1 web sender shows explicit foreground-only notice and calls `clearWatch()` on cleanup | **PASS** | `trip/[roomId]/page.tsx` renders `"Keep this screen open to share your location (browser pauses when locked or switched)"`, `/join` & `/` & `/privacy` state foreground limits honestly, and `geoTracker.ts` clears `watchPosition` (`clearWatch`), timers, `visibilitychange`, and WakeLock on stop/unmount/kill. |

---

## 4. Release 0.1 Pre-Deploy Gate Verdict

- **Automated Checks:** `pnpm run gate` (consistency + lint + typecheck + 45 unit tests), `pnpm run test:integration` (20 live Supabase PostGIS integration tests), `pnpm run test:e2e` (2 Playwright Chromium mocked-GPS E2E tests), `15`-sender load test (`3,010/3,010` broadcasts, `0` errors), and `pnpm build` — **ALL PASS**.
- **Recommendation:** **READY FOR T1.10** (Render/Vercel env configuration, production deploy, and 2-car real field drive).
