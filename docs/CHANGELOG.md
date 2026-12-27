# Changelog & Verification Baseline — RastaLive Documentation Package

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
