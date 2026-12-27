# Architecture Review Report — RastaLive v1.0 → v1.1

**Date:** 2026-12-22 | **Verdict:** The v1.0 foundation is sound (modular monolith, latest-location-only storage, durable flares, Safe Trip code ban). It was **not yet safe to start coding**: two defects would have broken the build or runtime, and several privacy and GPS logic gaps would have reached users.

---

## 1. Blockers Found and Fixed

| # | Problem in v1.0 | Evidence | Fix in v1.1 |
| :-- | :--- | :--- | :--- |
| B1 | Web build fails: `@rastalive/contracts` used `./x.js` imports that Next.js/Turbopack cannot map to `.ts` | Reproduced ("module has no exports at all"); build passes after fix | Extensionless imports; consistency check 14 |
| B2 | API would crash under plain `node`: contracts export raw TypeScript | Reproduced (`ERR_MODULE_NOT_FOUND`) | API runs with `tsx` in dev **and** production (ADR-020) |
| B3 | MapLibre v6 is ESM-only, needs WebGL2 and an explicit worker URL under Turbopack; none documented | MapLibre docs; worker load and layer render verified in headless Chromium | Recipe in `CLIENT_SPEC.md` |
| B4 | CI would fail once code exists: no Prisma generate, no `DATABASE_URL`, no Postgres for integration tests | Workflow inspection | CI rewritten |

## 2. Privacy and Security Gaps

| # | Gap | Fix |
| :-- | :--- | :--- |
| S1 | Any joiner could request role `GUIDE` or `GUARDIAN` | Role derived from invite purpose |
| S2 | A removed member could rejoin with the same code or link | Removal rotates code and general invite |
| S3 | Invite token sat in the URL query string, so it reached server and proxy logs | Token moved to URL fragment (`/join#t=`) |
| S4 | `SAFE_TRIP` has no code, but the only join route was `/join/[code]` | Single `/join` route reading the fragment |
| S5 | Kill Room kept destination, title, names and safety alerts | Shared `purgeRoom()` scrubs them; hard delete after 24h |
| S6 | An in-flight GPS write could re-create a location after Kill | Guarded UPSERT (tested on PostGIS) |
| S7 | Revoking a guardian link did not remove who had joined with it | `trip_participants.invite_id` |
| S8 | `public` tables can be exposed by a managed Data API | Row Level Security on all tables |
| S9 | Join screen needed title/expiry but no endpoint provided it | `POST /api/v1/trips/preview` |

## 3. Realtime and GPS Bugs

| # | Bug | Fix |
| :-- | :--- | :--- |
| G1 | 25s heartbeat with a 15s `LIVE` window: parked cars flapped to `WEAK SIGNAL` | Heartbeat 10s, timer-driven |
| G2 | Page reload reset `sequence` to 0, so every later fix was rejected | Sequence resumes from storage/snapshot |
| G3 | Page reload also created a new participant and used up capacity | Session persisted per room |
| G4 | First fix worse than 80m meant the user never appeared | First fix accepted up to 500m, badged |
| G5 | Freshness used the viewer's clock | Server-time offset |
| G6 | Guide pins required an idempotency key that the database did not store | Column and unique key added |
| G7 | `participant:status` lacked role/vehicle, so new markers could not be drawn | Fields added |

## 4. Product Risk You Should Know First

**A driver who opens Google Maps (including through our own "Open in Google Maps" button) hides the browser tab, and location sharing stops.** v1.0 did not address this. It does not invalidate the web MVP, but it limits convoy use to a mounted phone, a passenger's phone, or split screen (to be tested). Ticket **T0.6** is a go/no-go test with real drivers before any room UI is built.

## 5. Scope Decisions Made for a Solo Developer

These are recommendations applied to the docs; reverse any of them in `DECISION_LOG.md`.

- `SAFE_TRIP` cannot be created until Phase 2 (v1.0 was inconsistent about a Phase 1 preview).
- Drop `react-map-gl`; use `maplibre-gl` directly.
- Destination is set by tapping the map (no geocoding service).
- Demo simulator UI, "Seen by N" counts and route polylines move to after launch.
- Three-developer split replaced by one ordered backlog.

## 6. Corrected Claims

- Node 24 is **Maintenance** LTS since October 2026; Node 26 is Active LTS. We stay on 24.
- Prisma 7.10.1 does not require Node 24.11 (its engines field allows 20.19+, 22.12+, 24+). The 24.11 floor is now a project choice.
- Confirmed: npm `prisma@latest` is still `8.0.0-rc.45`; keep the `~7.10.1` pin.
- Confirmed: Antigravity's 24,000-byte rule-file limit and flat `.agents/rules/` scanning.

## 7. Not Verified (Check During Development)

- **`pnpm db:init` was not run end to end**: the Prisma schema engine could not be downloaded in the review sandbox. Schema validation, client generation and the security SQL (on stand-in tables) did pass. Run it first in T1.1.
- The `postgis/postgis` image pre-installs extra extensions that Prisma may report as drift (see `DEPLOYMENT.md` §5).
- No real phone, GPS, battery or load testing was done.
- v1.0 market figures and Next.js performance claims were not re-checked.
