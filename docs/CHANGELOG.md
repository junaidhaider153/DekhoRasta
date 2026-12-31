# Changelog & Verification Baseline — DekhoRasta *(formerly RastaLive)*

## Gap Sweep v1 — Hardening, Hosting Transparency & Docs Alignment (2026-12-30 – 2027-01-01)

* **Abuse, Presence & Socket Hardening (`DR-01`–`DR-04`):** Added hourly per-IP trip creation limit (`rate_limits.create_trip_per_ip_per_hour: 30`), automatic sweeper release of never-connected non-creator seats (`room.never_connected_release_minutes: 10`), offline-by-default REST participants with boot `resetPresence()`, shared 10-per-10s socket control-event rate limiter (`trip:join`, `trip:resync`, `roadflare:resolve`, `guidepin:expire`), and fixed `push-sw.js` notification icon path to `/icon-192.png`.
* **Hosting Transparency, Privacy & Dependency Hygiene (`DR-06`–`DR-09`):** Documented staying on Render Free (`ADR-028`), added a 3-second slow-request `"Server is waking up..."` notice across web entry/room flows, updated `/privacy` with plain-text contact (`dekhorasta@support`) and verified free-tier backup/log retention facts, resolved high `pnpm audit --prod` advisories (`effect` and `mysql2`) via `pnpm.overrides`, renamed the Render service to `dekhorasta`, and rewrote `docs/DEPLOYMENT.md` for Supabase Free + Render Free + Vercel Hobby.
* **Client Timeouts, Proxy Hop Fix & Documentation Alignment (`DR-10`–`DR-14`):** Added 75-second cold-start-safe `AbortController` timeouts (zero auto-retries) to `apps/web/src/lib/apiClient.ts`; added configurable `TRUST_PROXY_HOPS` (`2` on Render for Cloudflare edge -> Render LB -> Express, verified live across Wi-Fi and mobile data); aligned `docs/API_DOCUMENTATION.md` with all implemented routes/contracts (`PUT /route`, `/invitations`, `/location`, `/alerts/:alertId/ack`, `/push-subscriptions`); aligned architecture/design docs with direct per-update `live_locations` UPSERTs (`ADR-029`); and updated `README.md`, `CHANGELOG.md`, and policy documentation.
* **Honest Status:** Real-device field verification (`DR-05` / T2.6) is still pending; `SAFE_TRIP` remains disabled in `configs/trip_policy.yaml`.

---

## Phase 2 — Native Companion Sender & `SAFE_TRIP` Implementation (Code Complete, Feature-Flagged Off — 2026-12-29 – 2026-12-30)

* **`SAFE_TRIP` Backend & Web Guardian View (`T2.3`–`T2.5`):** Implemented individual labeled `SAFE_TRIP_GUARDIAN` 192-bit HMAC invites with redacted listing (`GET /invitations`) and isolated revocation (`DELETE /invitations/:inviteId`), PostGIS `OFF_ROUTE` (`PUT /route`) / `UNPLANNED_STOP` / `LOW_BATTERY` / `SIGNAL_LOST` advisory anomaly evaluator + `POST /alerts/:alertId/ack`, `push_subscriptions` migration (10th RLS-protected table) with Web Push / Expo Push delivery adapter, Web Guardian read-only map view, and `EmergencySheet` (`15`/`1122`/`130` `tel:` helpers).
* **Native Companion Sender (`T2.1`–`T2.2`):** Scaffolded `apps/mobile-sender` (Expo Development Build, top-level `RASTALIVE_BG_LOCATION` task, EAS build profiles), encrypted `expo-secure-store` session storage, native battery telemetry, headless HTTP `POST`/`DELETE /api/v1/trips/:id/location` with Socket.IO fan-out, and offline-safe Road Flares.
* **Gate:** `SAFE_TRIP` remains disabled in `configs/trip_policy.yaml` (`403 MODE_NOT_AVAILABLE`) until T2.6 / `DR-05` physical-device locked-screen field tests pass.

---

## Release 0.2 — `GUIDE_ME` Mode & Map-First UX Simplification (2026-12-28)

* Enabled `GUIDE_ME` (`T1.11`) with `GUIDE_JOIN` fragment invites, durable Guide Pins (`guidepin:create` / `guidepin:expire`, max 3 active, `<= 40` chars, 30-min TTL, idempotent retry), and `GuidePinDrawer`.
* Simplified `/`, `/join`, and `/trip/[roomId]` to 2-tap entry, full-bleed map, collapsible car strip, tap-car direct distance callouts, active-trip resume, and removed Google Maps handoff from the web MVP.

---

## Release 0.1 — Live `CONVOY` Web MVP & Brand Rename to DekhoRasta (2026-12-25 – 2026-12-27)

* Completed Phase 0 Geo-Sync PoC (`T0.0`–`T0.6`, Gate G0 GO with caveats on Android Chrome) and rebranded user-facing UI and documentation to **DekhoRasta** (`ADR-027`).
* Built and deployed `T1.1`–`T1.10`: Supabase PostGIS + Prisma 7 schema with deny-by-default RLS, HS256 participant JWTs + 192-bit HMAC invites + 6-char short codes, authenticated Socket.IO gateway with guarded PostGIS UPSERT, MapLibre GL 6 glide map, durable Road Flares, unified `purgeRoom()` + sweeper, leave/remove/rotate controls, `helmet` + redacted `pino` logging + `/privacy` + PWA manifest, Playwright mocked-GPS E2E suite, 15-sender load test, and live deploy on Vercel + Render + Supabase.

---

## v1.4 Deployment Readiness (2026-12-22)

Deployment guide rewritten for Vercel/Netlify; added `PORT` and `PUBLIC_WEB_URL`; `GUIDE_ME` disabled until T1.11; defined the no-session trip page, PoC key delivery and security headers; corrected estimates. Details: `REVIEW_REPORT.md`.

---

## v1.3 Development-Readiness Review (2026-12-22 — From v1.2 to v1.3)

Fixed stale-position and offline-replay gaps, the database setup trap and an open PoC channel; added stop sharing, flare resolve and alerts, abuse caps, a privacy draft, a tested initial migration and a new ticket plan (`CONVOY` first, receipts after launch, bots instead of k6). Schema unchanged. Details: `REVIEW_REPORT.md`.

---

## v1.2 Final Pre-Development Audit & Polish (2026-12-22 — From v1.1 to v1.2)

Independently audited every v1.1 file, SQL invariant, contract schema, and CI rule. Preserved all strong v1.1 improvements (`CLIENT_SPEC.md`, `DEPLOYMENT.md`, `REVIEW_REPORT.md`, fragment-only tokens, `purgeRoom()`, RLS, 10s heartbeat, solo backlog) and closed the remaining technical gaps and cross-doc drift:

| # | Severity | Issue Found in v1.1 | Fix in v1.2 |
| :-: | :-: | :--- | :--- |
| 1 | **High** | Guarded `live_locations` UPSERT locked `trip_rooms` (`r.status`) against concurrent Kill, but did **not** guard against concurrent `DELETE /participants/:pid` (removed/left participant) or unswept `expires_at <= NOW()`. | Updated guarded UPSERT in `TDD.md` §2.1 to join `trip_participants p` with `FOR SHARE OF r, p`, checking `r.expires_at > NOW()` AND `p.status = 'JOINED'`, with `FOR UPDATE` on participant removal/leave. |
| 2 | **High** | `DELETE /api/v1/trips/:id/participants/:pid` rotated the room's short code & general invite, but `@rastalive/contracts` lacked a response schema to return the rotated link/code to the creator, and `CLIENT_SPEC.md` did not specify updating `localStorage`. | Added `RemoveParticipantResponseSchema` (`rotatedInvite`) to `packages/contracts/src/schemas.ts`, documented it in `API_DOCUMENTATION.md` & `TDD.md`, and wired `localStorage` update rules in `CLIENT_SPEC.md` §2. |
| 3 | **High** | `DELETE /api/v1/trips/:id/invitations/:inviteId` in `API_DOCUMENTATION.md` did not reflect `TDD.md` §2.3a's rule that revoking an invite also removes participants joined via `invite_id`. Also `GUIDE_ME` `CREATOR` role semantics and `trip:resync` response behavior were slightly ambiguous. | Synced `API_DOCUMENTATION.md` with `TDD.md` §2.3a, clarified `GUIDE_ME` `CREATOR` optional GPS sharing, and specified `trip:resync` -> immediate `trip:state` emit. |
| 4 | **Medium** | `EventReceipt` had `@@id([eventId, participantId])` with no index leading on `participantId`, causing full-table scans on `purgeRoom()` deletes; `classifyAccuracy()` (`50m/80m/500m` first-fix rule) was only in prose. | Added `@@index([participantId])` on `EventReceipt` in `schema.prisma` and exported pure `classifyAccuracy()` in `packages/contracts/src/geo.ts`. |
| 5 | **Medium** | MapLibre v6 + Next.js Turbopack has a documented dev worker chunk resolution quirk (`vercel/next.js#99674`), and `ci.yml` checked `[ -d database/prisma/migrations ]` without checking non-empty. | Added a 2-line static `public/maplibre-gl-worker.mjs` fallback in `CLIENT_SPEC.md` §5 and hardened the `ci.yml` migration directory guard + `embed_invariants.mjs` RLS check. |
| 6 | **Minor** | Residual v1.1 drift: duplicate `10.` invariant numbering in `AGENTS.md`; `.nvmrc` (`24`) vs docs (`24.11`); `TRD.md` / `bootstrap` / `package.json` still said `pnpm >=9.0.0` despite pnpm 10 `onlyBuiltDependencies`; `geospatial.yaml` still listed `fallback_renderer: "leaflet"`; `SRS.md` still named `killRoomService.ts`. | Fixed all six drift points and added automated Check #17 in `scripts/check_consistency.mjs` so none can regress. |

---

## v1.1 Architecture Review (2026-12-22)

Fixed build and runtime blockers, closed membership and privacy gaps, corrected GPS logic, and replaced the three-developer plan with a solo backlog. New: `REVIEW_REPORT.md`, `CLIENT_SPEC.md`, `DEPLOYMENT.md`. Details and limits of verification are in the review report.

---

## v1.0 Initial Development-Ready Baseline (2026-12-22)

Built directly from `RastaLive_Technical_Research_Architecture_Blueprint_v1.1.pdf` and audited against live December 22, 2026 package registries and official platform documentation to eliminate Hour-1 engineering blockers:

### Key Engineering Verifications Built Into v1.0
1. **Prisma 7 + PostGIS Readiness:** Pinned `prisma ~7.10.1`, `@prisma/client ~7.10.1`, and `@prisma/adapter-pg ~7.10.1` (avoiding npm `latest`'s `8.0.0-rc.45` release candidate), kept `DATABASE_URL` in `/prisma.config.ts`, used `postgis/postgis:16-3.4-alpine` in `docker-compose.yml`, avoided `docker-entrypoint-initdb.d` crash-loops, and provided idempotent `scripts/init_db.mjs` + `scripts/embed_invariants.mjs` (`PRE_SCHEMA` PostGIS extension + `POST_SCHEMA` security/spatial invariants) plus `pnpm db:deploy` for CI/prod.
2. **Database-Level Anti-Stalking Guard:** Enforced `CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL)` and partial unique active short codes (`uq_active_trip_short_code`) directly in PostgreSQL alongside zero `LocationHistory` schema validation.
3. **Complete `@rastalive/contracts` Starter:** Pre-populated strict TypeScript `~5.9` + Zod `^4.6.0` REST DTOs, typed Socket.IO `ClientToServerEventMap` / `ServerToClientEventMap`, and pure Haversine/freshness/deep-link helpers.
4. **Verified Dec 2026 Stack Pins:** Node `>=24.11.0 <27.0.0`, Next.js `>=16.5.3`, MapLibre GL JS `^6.23.0`, `react-map-gl ^8.1.3`, Express `5.x`, Socket.IO `^4.8.4`, Expo Development Build background-location requirements (Phase 2), and Vercel AI SDK 7 + read-only MCP (Phase 4 opt-in, disabled by default).
5. **Automated 13-Check Consistency Gate:** `scripts/check_consistency.mjs` verifies Antigravity 24 KB/frontmatter limits, Prisma 7/PostGIS rules, `SAFE_TRIP` short-code ban, zero `LocationHistory` table, Phase 4 AI disabled flag, and sequential doc H2 numbering.
