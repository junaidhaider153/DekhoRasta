# DekhoRasta — Ephemeral Multi-User Live Convoy, Co-Pilot Guiding & Trip-Safety Platform

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-24.11%2B%20LTS-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)

> **Formerly `RastaLive` (ADR-027).** All user-facing UI, metadata, and public documentation use **DekhoRasta**; internal workspace package scopes (`@rastalive/api`, `@rastalive/web`, `@rastalive/contracts`) remain unchanged for build and deploy stability.

> **One temporary trip room for every journey that matters.** Friends, family convoys, and travelers share a single live map via QR code or fragment-only invite link—seeing live vehicle positions, direct distances, 1-tap Road Flares, and temporary Guide-Me pins—with zero 24/7 surveillance, zero saved location history, and immediate Kill Room erasure.

---

## Current Project Status (2027-01-01)

- **Live Web MVP (`CONVOY` + `GUIDE_ME`, Release 0.1 / 0.2):** Deployed and live on **Vercel Hobby** (`https://dekhorasta.vercel.app`), **Render Free** (`https://dekhorasta.onrender.com`, Singapore), and **Supabase Free** (PostgreSQL 16 + PostGIS 3.4, Singapore, Data API disabled, deny-by-default RLS on all 10 tables).
- **Phase 2 (`SAFE_TRIP` + Native Companion Sender):** Backend (`SAFE_TRIP` per-guardian invites, PostGIS anomaly evaluator, `push_subscriptions` + Web/Expo Push, headless HTTP `/location`), Web Guardian view + `EmergencySheet`, and `apps/mobile-sender` (Expo Development Build) are code-complete and verified by automated unit and live Supabase integration tests. **`SAFE_TRIP` remains intentionally disabled** in `configs/trip_policy.yaml` (`enabled_modes: ["CONVOY", "GUIDE_ME"]`) until real-device locked-screen field checks (`DR-05` / T2.6) are completed and logged.
- **Evidence-First Honesty (ADR-010):** No battery-drain, GPS accuracy, highway recovery, or capacity figure is published unless measured and logged in `reports/`. On Render Free hosting, the API sleeps after ~15 minutes idle (~50–60s cold start; `ADR-028`).

---

## Core Architecture in One Glance

- **One Ephemeral Trip-Room Engine, Three Modes:**
  1. **`CONVOY` (Live Web):** 2–15 vehicles on one shared MapLibre GL 6 map with tap-car Haversine direct distances and durable 1-tap Road Flares (`CHAI`, `FUEL`, `PUNCTURE`, `TRAFFIC`, `WAIT_UP`, `REACHED`, `EMERGENCY`).
  2. **`GUIDE_ME` (Live Web):** 1–5 travelers + 1 Guide who drops temporary directional pins (`<= 40` chars, max 3 active, 30-min TTL) directly on the live map.
  3. **`SAFE_TRIP` (Phase 2 — Feature-Flagged Off Until Field QA):** 1 traveler + 1–5 view-only guardians with 192-bit private HMAC tokens (short codes banned at API + PostgreSQL `CHECK`), viewer transparency, Kill Room, advisory PostGIS off-route/stop/battery/signal alerts, and native locked-screen background GPS (`apps/mobile-sender`).
- **Server-Authoritative Control & Realtime:** `Next.js >=16.5.3 + MapLibre GL JS v6` <-> `Express 5 + Socket.IO 4.8.4` <-> `PostgreSQL 16 + PostGIS 3.4 (Prisma 7.10)`.
- **Dual Delivery Semantics (ADR-013, ADR-029):** GPS updates use **latest-value direct single-row UPSERTs** to `live_locations` under `FOR SHARE OF r, p` (zero permanent history table; rate-limited `6/10s`); Road Flares and Guide Pins use **durable persist-before-ack events** with UUID idempotency and reconnect recovery via `trip:resync`.
- **Policy & Abuse Controls (`configs/trip_policy.yaml`):** Per-IP creation caps (`create_trip_per_ip_per_minute: 10` and `create_trip_per_ip_per_hour: 30` behind `TRUST_PROXY_HOPS`), automatic release of never-connected non-creator seats (`room.never_connected_release_minutes: 10`), offline-by-default presence with boot `resetPresence()`, and a 10-per-10s socket control-event limiter.

---

## Monorepo Layout

| Workspace / Path | Purpose |
| :--- | :--- |
| `apps/api` (`@rastalive/api`) | Express 5 + Socket.IO 4.8 + Prisma 7 + PostGIS API, room sweeper, and guardian anomaly evaluator |
| `apps/web` (`@rastalive/web`) | Next.js 16.5 + React 19 + MapLibre GL 6 web client (`/`, `/join`, `/trip/[roomId]`, `/privacy`) |
| `apps/mobile-sender` (`@rastalive/mobile-sender`) | Phase 2 Expo Development Build native companion sender (`expo-location`, `expo-task-manager`, `expo-secure-store`) |
| `packages/contracts` (`@rastalive/contracts`) | Shared Zod 4 REST DTOs, Socket.IO event contracts, and pure Haversine/accuracy helpers |
| `database/` | Prisma 7 schema, forward migrations, and PostGIS/RLS/anti-stalking SQL invariants |
| `configs/` | Single-source-of-truth YAML policies (`trip_policy.yaml`, `geospatial.yaml`, `agent.yaml`) |
| `tests/e2e/` & `scripts/` | Playwright mocked-GPS E2E suite, `fake_drivers.mjs` load/bot runner, and `check_consistency.mjs` |

---

## Quickstart & Verification

Prerequisites: **Node.js `>=24.11.0 <27.0.0`** (`.nvmrc`: `24`), **pnpm 10** (`pnpm@10.34.10`), and a PostgreSQL 16 + PostGIS database (local Docker `docker-compose.yml` or dev Supabase Session pooler on port `5432`).

```bash
# 1. Install workspace dependencies
pnpm install

# 2. Configure environment variables
# Copy .env.example -> .env (for apps/api + Prisma)
# Copy NEXT_PUBLIC_* lines -> apps/web/.env.local

# 3. Generate Prisma 7 client and apply forward migrations
pnpm db:generate
pnpm db:deploy

# 4. Run API + Web locally
pnpm dev
```

### Verification Suite

```bash
pnpm run gate              # Consistency checker + ESLint + TypeScript + all unit tests
pnpm run test:integration  # Live PostgreSQL/PostGIS security, race, and API/Socket integration tests
pnpm run test:e2e          # Playwright mocked-GPS end-to-end CONVOY & privacy flow
pnpm build                 # Production typecheck/build across apps/api, apps/web, and apps/mobile-sender
```

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the complete Render Free + Supabase Free + Vercel Hobby deployment runbook.

---

## Documentation Package Map

| Document | Purpose |
| :--- | :--- |
| `AGENTS.md` & `ANTIGRAVITY_MASTER_PROMPT.md` | Always-on AI coding agent constitution, invariants, and skill index |
| `docs/DEPLOYMENT.md` | Live deployment & operations runbook (Supabase Free + Render Free + Vercel Hobby) |
| `docs/API_DOCUMENTATION.md` | REST `/api/v1/*` endpoints, Socket.IO event contract, rate limits, and flare lifecycle |
| `docs/DATABASE_SCHEMA.md` | PostgreSQL 16 + PostGIS ERD (Mermaid), Prisma 7 setup, RLS, and retention caveats |
| `docs/ARCHITECTURE.md` & `docs/DECISION_LOG.md` | System/sequence diagrams and ADRs (`ADR-001`–`ADR-029`) |
| `docs/CLIENT_SPEC.md` & `docs/UI_SPEC.md` | Routes, sessions, GPS pipeline, MapLibre setup, error states, and screen specs |
| `docs/PRD.md`, `docs/TRD.md`, `docs/TDD.md`, `docs/SRS.md` | Product, technical, design, and formal requirements specifications |
| `docs/TESTING_STRATEGY.md` | Unit, PostGIS integration, Playwright mocked-GPS E2E, bot load, and Pakistan field QA |
| `docs/ROADMAP.md` & `docs/DEVELOPMENT_PLAN.md` | Phased roadmap, ticket backlog (`T0.0`–`T4.4`), and exit gates |
| `docs/PRIVACY_AND_TERMS_DRAFT.md` | Privacy copy backing `/privacy` |
| `docs/AI_AGENT_ARCHITECTURE.md` | Phase 4 opt-in AI Trip Co-Pilot design (disabled in `configs/agent.yaml`) |
| `docs/REVIEW_REPORT.md` & `docs/RESEARCH_AND_VERIFICATION.md` | Pre-development verification audit and technology/field research |
| `docs/CHANGELOG.md` | Full version history (v1.0 through Gap Sweep v1) |

---

## License

MIT License — see [LICENSE](LICENSE).
