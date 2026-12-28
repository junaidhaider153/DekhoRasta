# DekhoRasta — Ephemeral Multi-User Live Convoy, Co-Pilot Guiding & Trip-Safety Platform

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/node-24.11%2B%20LTS-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)

> **Formerly `RastaLive` (ADR-027).** All user-facing UI and branding use **DekhoRasta**; internal workspace scopes (`@rastalive/api`, `@rastalive/web`, `@rastalive/contracts`) remain unchanged for build and deploy stability.

> **One temporary trip room for every journey that matters.** Friends, family convoys, and travelers share a single live map via QR code or invite link—seeing live vehicle positions, pairwise gaps, 1-tap Road Flares, and temporary "Turn Here" Guide-Me pins—with zero 24/7 surveillance and automatic expiry on arrival.

> **Status: Documentation & Engineering Scaffold v1.4 (Dec 22, 2026; start with `docs/REVIEW_REPORT.md`).** No battery-drain, GPS accuracy, highway recovery, or willingness-to-pay figure is claimed until measured on physical devices (`docs/TESTING_STRATEGY.md`).

---

## Core Architecture in One Glance

- **One Ephemeral Trip-Room Engine, Three Modes:**
  1. **`CONVOY` (Phase 1 Web):** 2–15 vehicles on one shared map with direct/route gaps and 1-tap Road Flares (`CHAI`, `FUEL`, `PUNCTURE`, `TRAFFIC`, `WAIT_UP`, `REACHED`, `EMERGENCY`).
  2. **`GUIDE_ME` (Phase 1 Web):** 1–5 travelers + 1 Guide who taps the live map to drop temporary directional pins (e.g., *"Turn left — blue gate"*) with 1-tap Google Maps handoff.
  3. **`SAFE_TRIP` (Phase 2 Native Sender):** 1 traveler + 1–5 view-only guardians with 192-bit private tokens (short codes disabled), viewer transparency, Kill Room, and advisory off-route/stop alerts. *(Not available in the launch MVP; it ships with the Phase 2 Expo Native Sender.)*
- **Server-Authoritative Control & Realtime:** `Next.js >=16.5.3 + MapLibre GL JS v6` <-> `Express 5 + Socket.IO 4.8.4` <-> `PostgreSQL 16 + PostGIS 3.4 (Prisma 7.10)`.
- **Dual Delivery Semantics:** GPS coordinates use **latest-value UPSERT** (zero permanent history); Road Flares and Guide Pins use **durable persisted events** with server acknowledgement and reconnect recovery.

---

## Start Developing

1. Read `docs/REVIEW_REPORT.md`, then `docs/MVP_FAST_TRACK.md` (setup commands).
2. Open `rastalive/` in Antigravity and run `/bootstrap`.
3. Work through `docs/DEVELOPMENT_PLAN.md` one ticket at a time, using the prompt in its §8.
4. **Golden Rule:** pass the two-real-phone test (Gate G0) before building room UI.

| Priority | Milestone | Rough effort (focused days) |
| :--- | :--- | :---: |
| P0 | Two phones on a deployed map (Gate G0) | 4 |
| P0 | Release 0.1: `CONVOY` | 13 |
| P0 | Release 0.2: `GUIDE_ME` | 1.5 |
| Later | Native sender, `SAFE_TRIP`, pilot, AI | not estimated |

About 19 focused days in total, roughly double at half days. This is a planning guess.

---

## Documentation Package Map

| Document | Purpose |
| :--- | :--- |
| `AGENTS.md` & `ANTIGRAVITY_MASTER_PROMPT.md` | Always-on AI coding agent constitution, invariants, and skill index |
| `docs/REVIEW_REPORT.md` | What v1.4 changed, what was run, and what is unverified (earlier reviews in `docs/history/`) |
| `docs/PRIVACY_AND_TERMS_DRAFT.md` | Draft text for `/privacy` |
| `reports/TEMPLATE_phase0_geosync_poc.md` | Gate G0 field-test sheet |
| `database/prisma/migrations/` | Ready initial migration with PostGIS and security invariants |
| `docs/CLIENT_SPEC.md` | Routes, sessions, GPS pipeline, map setup, backgrounding, PWA |
| `docs/DEPLOYMENT.md` | Hosting, environment, releases, troubleshooting |
| `docs/MVP_FAST_TRACK.md` | Vertical-slice fast track to get Phase 1 Web MVP running immediately |
| `docs/PRD.md` | Product Requirements Document (vision, 3 modes, anti-bloat scope, user journeys) |
| `docs/TRD.md` | Technical Requirements Document (verified Dec 2026 stack, GPS/Wake Lock, PostGIS, security) |
| `docs/TDD.md` | Technical Design Document (modular monolith, dual delivery semantics, Kill Room, MapLibre glide) |
| `docs/SRS.md` | Software Requirements Specification (formal FR/NFR IDs + traceability matrix) |
| `docs/API_DOCUMENTATION.md` | REST `/api/v1/*` endpoints, Socket.IO event contract, flare receipt lifecycle |
| `docs/DATABASE_SCHEMA.md` | PostgreSQL 16 + PostGIS ERD (Mermaid), Prisma 7 setup, rolling location & deletion caveats |
| `docs/AI_AGENT_ARCHITECTURE.md` | Part A: Phase 4 opt-in AI Trip Co-Pilot (Vercel AI SDK 7 + MCP); Part B: Coding Agent workflow |
| `docs/TESTING_STRATEGY.md` | Geospatial unit, PostGIS security, Playwright mocked-GPS E2E, load, M-2/M-3 highway & battery QA |
| `docs/ROADMAP.md` & `docs/DEVELOPMENT_PLAN.md` | Phased roadmap, solo-developer ticket backlog (`T0.0`–`T4.4`), exit gates |
| `docs/ARCHITECTURE.md` & `docs/DECISION_LOG.md` | System/sequence diagrams and ADRs (`ADR-001`–`ADR-025`) |
| `docs/UI_SPEC.md` | Screen-by-screen specs (Create/Join, Convoy Map, Guide-Me, Safe Trip Viewer, simulator) |
| `docs/RESEARCH_AND_VERIFICATION.md` | Independent December 22, 2026 technology, market, and Pakistan field audit |
| `docs/ANTIGRAVITY_GUIDE.md` | How Antigravity rules, skills, and Next.js/Prisma skills operate |
| `docs/CHANGELOG.md` | v1.0–v1.4 change log |

---

## License

MIT License — see [LICENSE](LICENSE).
