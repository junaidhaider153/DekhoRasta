# Architecture Review Report — RastaLive v1.2 → v1.3

**Date:** 2026-12-22 | **Verdict:** v1.2 was close to ready. The architecture, privacy model and stack stay. v1.3 closes gaps that would have shown up on real phones or on the first day of setup. The earlier review is in `history/REVIEW_REPORT_v1.1.md`.

---

## 1. Problems Found and Fixed

| # | Severity | Problem in v1.2 | Fix |
| :-: | :-: | :--- | :--- |
| 1 | High | A heartbeat repeated the last position and reset the freshness clock, so a phone with frozen GPS showed as `LIVE` at the wrong place | Separate position age (`capturedAt`) from connection age; refresh the fix when the browser is silent (ADR-021) |
| 2 | High | `socket.io-client` buffers `emit` while offline, which would replay old GPS despite the "never replay" rule | `volatile.emit`; no connection state recovery (ADR-022) |
| 3 | High | Compose and CI created the app database as `POSTGRES_DB`, where the PostGIS image preloads extensions that can trigger Prisma drift or reset prompts | Bootstrap database name; Prisma creates a clean `rastalive` |
| 4 | High | The PoC channel would be deployed publicly with no access control | `POC_KEY`; PoC deleted in T1.3 |
| 5 | High | No way to stop sharing without leaving | `location:stop`, FR-21 |
| 6 | Medium | A driver would not notice a flare; no way to resolve one, although `RESOLVED` existed | Sound/vibration/banner, `roadflare:resolve` |
| 7 | Medium | "Precise location" off meant the user silently never appeared | Explanatory state, FR-24 |
| 8 | Medium | Clearing the URL fragment broke "Copy link" for in-app browsers and reloads before joining | Keep the token in `sessionStorage` until joined |
| 9 | Medium | "Lead vehicle" and "2.4 km behind" were undefined and not computable from direct distance | Distance from you |
| 10 | Medium | No guide-pin TTL, viewer cap, active-room cap or object-level checks; all viewers could see the join code | Added to config, API and tests; code visible to creator only |
| 11 | Medium | UI spec and PRD still included "Seen by N"/receipts that the plan deferred | Receipts consistently after launch |
| 12 | Medium | No privacy/terms content although `/privacy` was a route | `PRIVACY_AND_TERMS_DRAFT.md` |
| 13 | Medium | No awareness of existing convoy apps | PRD §6 and a 30-minute trial in T0.0 |

## 2. Speed Changes for a Solo Developer

- Deploy an empty skeleton on day 1.
- Initial database migration ships ready and was tested on PostGIS.
- Fake-driver bots replace driving for daily tests and replace k6.
- `CONVOY` releases first; `GUIDE_ME` follows.
- Flare receipts deferred (ADR-023).

The estimate stays about 18.5 focused days. The time saved by the cuts pays for the fixes above; I have not shortened it on paper.

## 3. Kept As Is

Modular monolith, Express 5 + Socket.IO, PostgreSQL + PostGIS with latest-location-only storage, Prisma 7 pin, fragment-only invite tokens, `purgeRoom()`, RLS, the `SAFE_TRIP` code ban, the Phase 2 native gate and the Phase 4 AI gate. The database schema is unchanged.

## 4. What Was Actually Run

- Existing consistency check (passed before changes) and the updated check (after).
- `prisma generate` 7.10.1 and contracts typecheck.
- Initial SQL applied with `psql` to PostgreSQL 16 + PostGIS: `SAFE_TRIP` code rejected, duplicate active code rejected, guarded UPSERT worked.

## 5. Not Verified (Check During Development)

- `pnpm db:init` / `prisma migrate` end to end: the sandbox could not download Prisma's native schema engine, so the migration SQL was produced with its WASM build. If `migrate dev` proposes a second migration, read it before accepting and never accept dropping `uq_active_trip_short_code`.
- The Docker image and compose change (checked against the image's init script, not run), CI on GitHub, Node 24 itself (the sandbox had Node 22).
- Real phones, GPS, battery, load and hosting.
- Hosting prices and competitor features come from third-party pages and listings.

## 6. Decisions for You

Confirm or reverse: receipts after launch (ADR-023), `CONVOY` first (ADR-025), and whether G0 allows passenger-only use.
