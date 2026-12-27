# Independent Research & Technical Verification Audit — RastaLive

**Document Version:** 1.3 | **Audit Date:** 22 December 2026  
**Scope:** Independent verification of `RastaLive_Technical_Research_Architecture_Blueprint_v1.1.pdf` against live December 22, 2026 software registries, browser/OS specs, pricing pages, and Pakistan field context.

---

## 1. Verified Technology & Registry Audit (22 December 2026)

| Component | Verified Status (22 Dec 2026) | Implementation Action |
| :--- | :--- | :--- |
| **Node.js LTS** | Node 26 is Active LTS (since Oct 28, 2026; EOL Apr 2029); Node 24 is Maintenance LTS (since Oct 20, 2026; security patches through Apr 30, 2028). Prisma 7.10.1 accepts `^20.19`, `^22.12`, `>=24.0`. | `.nvmrc` is `24` (`engines: >=24.11.0 <27.0.0` as project floor). |
| **Next.js** | **`next@16.5.3`** (published 17 Dec 2026) is latest stable. Next.js 16.5 delivers ~4.2x faster Turbopack cold builds, 38% less peak memory, automatic cache GC, and coding-agent skills (`npx skills add vercel/next.js --skill next-performance`). | Pin `next >=16.5.3` + React 19.3+. |
| **MapLibre GL JS (Direct)** | **`maplibre-gl@6.23.x`** (`6.23.0` / `6.23.1`, BSD-3-Clause, ESM-only, WebGL2 required). Wrapper dropped in v1.1 to reduce bundle/compat risk. | Pin `maplibre-gl ^6.23.0`, used directly with explicit `setWorkerUrl` (`CLIENT_SPEC.md` §5, including Turbopack static-worker fallback). |
| **Express & Socket.IO** | **Express `5.x`** (`5.3.0`) and **`socket.io@4.8.4`** (published 25 Sep 2026). Socket.IO default delivery is at-most-once; Redis adapter traffic is unauthenticated internal traffic. | Deploy as modular monolith on persistent Node host; persist flares/pins before ack (`ADR-013`). |
| **Prisma ORM 7 + PostGIS** | **CRITICAL:** npm `prisma@latest` installs **`8.0.0-rc.45`** (release candidate without `schema.prisma` or `migrate dev`). Stable line is **Prisma 7 (`7.10.1`)**, supported 18 months post-8.0 GA. Prisma 7 rejects `url` inside `schema.prisma` and requires `@prisma/adapter-pg`. | Strictly pin `prisma ~7.10.1`, `@prisma/client ~7.10.1`, `@prisma/adapter-pg ~7.10.1`, TS `~5.9.0`. Embed PostGIS + `CHECK`/partial unique indexes via `pnpm db:init`. |
| **Zod** | **Zod `4.6.x`** (`^4.6.0`) is current stable. | Pin `zod ^4.6.0` in `@rastalive/contracts`. |
| **Expo Background Location (P2)** | `expo-location` + `expo-task-manager` requires **Expo Development Build** (unsupported in Expo Go), top-level `TaskManager.defineTask`, Android `FOREGROUND_SERVICE_LOCATION` + `ACCESS_BACKGROUND_LOCATION`, iOS `UIBackgroundModes: ["location"]` + `Always`. Stops when user force-terminates app. | Gate `SAFE_TRIP` background claims strictly behind Phase 2 native testing and store-policy approval. |
| **Vercel AI SDK 7 + MCP (P4)** | **`ai` v7 + `@ai-sdk/mcp`** (Apache-2.0, ESM Node 22+) provides typed structured outputs, MCP tool discovery, and `readOnlyHint`/`toolApproval` hooks. | Designated Phase 4 opt-in framework (`configs/agent.yaml`: `enabled: false` in Phases 0–3). |

---

## 2. Verified Realtime, Map & Market Economics (22 December 2026)

* **Supabase Realtime Limits (checked 16–22 Dec 2026):** Free tier caps at 200 concurrent connections, 100 msg/s, 100 joins/s, and 2M messages/mo. Three 10-car rooms @ 3s cadence approach 90–100 deliveries/s before presence/flares — confirming v1.1's decision to run a **server-authoritative Express 5 + Socket.IO 4.8 monolith** for predictable cost and ingress validation.
* **Map Provider Reference (checked 22 Dec 2026):** OpenFreeMap offers free public vector tiles (no SLA -> keep provider configurable); MapTiler Free is non-commercial/prototyping only (Flex $30/mo); Mapbox GL JS offers 50k web map loads free ($5/1k after) & 100k Directions free ($2/1k after); Google Maps Platform lists Starter $100 / Essentials $275 / Pro $1,200 bundles + PAYG SKUs. Use universal Google Maps deep-links for $0 navigation handoff.
* **Market Benchmarks (Secondary Context Only):** Life360 Q3 2026 (9 Nov 2026): 107.7M MAU, 3.4M Paying Circles, $174.1M quarterly revenue. Global personal safety app estimates: $1.11B–$2.03B (2026). Neither constitutes a validated Pakistan consumer willingness-to-pay forecast; validate B2B2C tour/van demand via interviews (`RQ-08`).
* **Pakistan Field Context:** PTA/Opensignal Q2 2026 covers 20 cities (not carriageway mileposts), and USF M-3 (54.92 km) / M-4 (70.67 km) records are historical intervention baselines — live route performance must be measured in Phase 0–3 field tests. Official verified helplines: Police `15`, Rescue `1122`, NHMP Motorway Police `130` (user-initiated shortcuts only).

---

## 3. Open Research Backlog (`RQ-01` – `RQ-10`)

| ID | Question | Priority & Method |
| :--- | :--- | :--- |
| **RQ-01** | Real battery drain (%/hr) of adaptive foreground tracking + MapLibre on mid-range Android & iOS? | Critical — repeated controlled physical runs |
| **RQ-02** | Optimal GPS accuracy & cadence thresholds to minimize jitter without excessive stale state? | Critical — urban & M-3/M-2 datasets |
| **RQ-03** | Optimal off-route (`500m` vs `750m`) and stop (`5m` vs `8m`) thresholds for minimal false guardian alarms? | Critical — consented route runs |
| **RQ-04** | Exact Play Store / App Store review evidence needed for `ACCESS_BACKGROUND_LOCATION`? | High — Phase 2 policy audit & test builds |
| **RQ-05** | Acceptable MapLibre WebGL FPS on low-end Android phones? | High — Phase 0 hardware matrix (Leaflet fallback) |
| **RQ-06** | Socket.IO VPS cost/control vs. server-mediated Supabase Broadcast at real fan-out? | High — Phase 1/3 bot load benchmark |
| **RQ-07** | OpenFreeMap/OSM street & geocoding coverage in target Pakistani neighborhoods vs. Google Maps? | High — named locality audit |
| **RQ-08** | Will northern tour operators & university/office van coordinators pay for branded trip rooms? | Medium — 5–10 structured interviews + pilot |
| **RQ-09** | Exact retention period for `safety_alerts` & `room_audit_events` post-expiry? | High — privacy/legal review |
| **RQ-10** | Should `SAFE_TRIP` stay a mode inside RastaLive or split into a separate UX brand? | Medium — post-MVP usability testing |

---

## 4. v1.1 Verification (22 December 2026)

| Check | Result |
| :--- | :--- |
| npm registry | `next 16.5.3`, `maplibre-gl 6.23.1`, `socket.io 4.8.4`, `express 5.3.0`; `prisma@latest` = `8.0.0-rc.45` |
| Next.js build with contracts + MapLibre | Failed with `.js` imports; passed after fix; worker loaded in headless Chromium |
| Security SQL on PostgreSQL 16 + PostGIS 3.4 | Constraint, partial index, guarded UPSERT and RLS behaved as designed (stand-in tables) |
| MapLibre v6 | https://maplibre.org/maplibre-gl-js/docs/guides/v5-to-v6-migration-guide/index.md |
| Antigravity rules | https://antigravity.google/docs/rules.md |
| Node schedule | https://nodejs.org/en/blog/announcements/evolving-the-nodejs-release-schedule |
| Supabase Data API default | https://supabase.com/changelog/45329 |

---

## 5. v1.3 Re-check (22 December 2026)

| Check | Result |
| :--- | :--- |
| npm registry | `next 16.5.3`, `maplibre-gl 6.23.1`, `socket.io 4.8.4`, `express 5.3.0`, `zod 4.6.x`, Prisma stable `7.10.1` (`latest` tag `8.0.0-rc.45`) |
| Tooling majors | TypeScript `latest` 7.1.2; `typescript-eslint` supports `<6.1.0`; `pnpm latest` 12.x (pin 10.34.10 kept) |
| Database | Initial migration generated from `schema.prisma` with the Prisma schema engine (WASM build, same engine commit), applied with `psql` on PostgreSQL 16 + PostGIS; invariants tested |
| Contracts | `pnpm --filter @rastalive/contracts typecheck` passes (Node 22 in the sandbox) |
| PostGIS image | Upstream init script loads extensions into `POSTGRES_DB`: https://github.com/postgis/docker-postgis/blob/master/initdb-postgis.sh |
| Antigravity | Rules need a valid `trigger`; 24,000 bytes per file; workflows retired 19 Oct 2026 in favour of skills (third-party guides: https://neurohive.io/en/guides/google-antigravity-guide/ , https://dev.to/getvibekits/antigravity-is-retiring-workflows-heres-how-to-move-them-to-skills-in-2-minutes-4heb ); settings and `/plan`: https://antigravity.google/docs/settings/ |
| Hosting | Vercel Hobby non-commercial only; Railway Hobby $5/month includes $5 usage (third-party 2026 summaries; confirm on the vendor pages) |
| Alternatives | https://packbound.net/ , https://sharedroutes.app/ , https://play.google.com/store/apps/details?id=app.vamio (listings only, not tested) |
