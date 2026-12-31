# Technical Requirements Document (TRD) — RastaLive

**Document Version:** 1.3 | **Date:** 2026-12-22 | **Status:** Pre-development engineering baseline  
**Single Source of Truth Configs:** `configs/trip_policy.yaml`, `configs/geospatial.yaml`, `configs/agent.yaml`

---

## 1. Verified Technology Stack & Rationale (22 December 2026)

Every dependency below was verified against live npm/official documentation on **22 December 2026**:

| Layer | Technology | Pinned Baseline | Engineering Rationale |
| :--- | :--- | :--- | :--- |
| **Runtime** | Node.js LTS | `>=24.11.0 <27.0.0` (`.nvmrc: 24`) | Node 26 is Active LTS; Node 24 (Krypton) is Maintenance LTS (supported through Apr 2028) and remains the project baseline. The 24.11 floor is a project choice. |
| **Monorepo** | pnpm Workspaces | `pnpm >=10.0.0` (`packageManager: pnpm@10.34.10`) | Fast deterministic installs via `corepack enable`, `onlyBuiltDependencies` build-script controls, workspace protocol (`@rastalive/contracts`). |
| **Language** | TypeScript | `~5.9.0` (`strict: true`) | Required by Prisma 7+ (`>=5.9`) and Zod 4; end-to-end strict types across web, API, and mobile. |
| **Web App** | Next.js + React + Tailwind | `next >=16.5.3`, `react ^19.3`, Tailwind CSS | `16.5.3` (Dec 17, 2026) delivers ~4.2x faster Turbopack cold builds & latest security fixes. Live map/GPS/Socket screens run as Client Components; public viewer routes use App Router. |
| **Mapping** | MapLibre GL JS (direct) | `maplibre-gl ^6.23.0` | BSD-3-Clause / MIT GPU-accelerated vector map renderer. ESM-only, **WebGL2 required**, explicit worker URL (`CLIENT_SPEC.md` §5). Configurable OpenFreeMap tiles. Devices without WebGL2 get a list view; Leaflet is a later option. |
| **Backend API** | Express + TypeScript | `express ^5.2.1` (`5.3.0`) | Modular monolith in one deployable service (`apps/api`). Native async error handling; no Express 4 regex route params. |
| **Realtime** | Socket.IO | `socket.io ^4.8.4` | Server-authoritative ingress validation, room isolation, presence, and fan-out without Supabase Free's 100 msg/s ceiling. One persistent Node host (ADR-026): Netlify Functions do not hold WebSockets; Vercel Functions do, but with a time limit and no shared memory between instances. |
| **Validation** | Zod | `zod ^4.6.0` | Runtime validation of 100% of REST bodies, route params, and Socket.IO payloads in `@rastalive/contracts`. |
| **Database** | PostgreSQL 16 + PostGIS 3.4 + Prisma 7 | `prisma ~7.10.1`, `@prisma/client ~7.10.1`, `@prisma/adapter-pg ~7.10.1`, `pg ^8.13.0` | **Critical Dec 2026 catch:** npm `prisma@latest` installs `8.0.0-rc.45` (release candidate). Pin `~7.10.1` strictly; keep URL in `/prisma.config.ts`; embed PostGIS + `CHECK`/partial indexes via `pnpm db:init`. |
| **Cache / Scale** | Redis | **Deferred (Post-MVP)** | Single API instance + PostgreSQL covers initial 15–30 sender rooms. Add `@socket.io/redis-adapter` on private/authenticated Redis only when multi-node scaling is justified. |
| **Native Sender (P2)** | Expo / React Native | Latest Expo SDK (`expo-location`, `expo-task-manager`) | Required for Phase 2 locked-screen `SAFE_TRIP` background GPS (Expo Development Build — NOT Expo Go). |
| **Testing** | Vitest, Supertest, Playwright, Node Socket.IO bots | Latest stable | Fast unit/component (`~380ms` watch), Postgres/PostGIS integration, mocked-GPS browser E2E, 15/30/50 load testing with `scripts/fake_drivers.mjs` (k6 has no native Socket.IO client, so it would need hand-written protocol framing). |

---

**Approved additional packages** (anything else needs approval): `tsx` (runtime, ADR-020), `jose`, `cors`, `helmet`, `express-rate-limit`, `pino`, `yaml`, `dotenv`, `socket.io-client`, `qrcode`, `eslint` + `typescript-eslint`. Commit the lockfile.

**Tooling pins:** keep TypeScript `~5.9.0`. npm `latest` is TypeScript 7.x, which `typescript-eslint` does not support yet (peer range `<6.1.0`), and scaffolders may install it. Likewise `prisma@latest` is a release candidate and `pnpm@latest` is a newer major. Always install with explicit versions.

---

## 2. Browser, PWA & Native Geolocation Constraints

1. **Browser Geolocation (`watchPosition`):**
   - Requires HTTPS (or `localhost`) and explicit user permission. Callback frequency is governed by the OS/browser, NOT a fixed timer.
   - Always call `navigator.geolocation.clearWatch(id)` on stop, unmount, permission denial, or room end.
   - Mobile browsers throttle or suspend callbacks when the screen locks or tab moves to background; Service Workers have **no Geolocation API**.
2. **Screen Wake Lock API:**
   - Feature-detect `navigator.wakeLock?.request("screen")` while the page is visible in `CONVOY`/`GUIDE_ME` foreground dashboard mode; re-acquire on `visibilitychange` when returning to foreground.
   - Automatically released by the OS on hide, manual power lock, or low battery — never treat as background execution.
3. **Battery Status API:**
   - Limited browser availability (absent on iOS Safari and restricted across engines). Feature-detect strictly as optional telemetry (`batteryPct: number | null`); never infer battery death from lost connectivity.
4. **Native Companion Sender (Phase 2 — `apps/mobile-sender`):**
   - Requires Expo Development Build (`expo prebuild` / EAS Build) — background location is unsupported in Expo Go.
   - Top-level `TaskManager.defineTask(...)` registration.
   - Android: `FOREGROUND_SERVICE_LOCATION` + persistent notification + `ACCESS_BACKGROUND_LOCATION` (requires Play Store background-location policy justification).
   - iOS: `UIBackgroundModes: ["location"]` in `Info.plist` + sequential `requestForegroundPermissionsAsync()` -> `requestBackgroundPermissionsAsync()` (`Always`).
   - Explicit user disclosure: Expo documents that background location stops if the user force-terminates the app.

---

## 3. Centralized Realtime Architecture & Delivery Semantics

* **Why Centralized Socket.IO Over Full-Mesh WebRTC (ADR-005):** A full mesh scales at `N*(N-1)/2` peer connections (105 for 15 cars, 435 for 30 cars) and requires signaling + TURN relay with zero benefit for small JSON coordinates. One server-authoritative Socket.IO server validates identity, enforces rate limits, and fans out cleanly.
* **Why Separate Location Semantics From Flare Semantics:**
  - Socket.IO default delivery is **at-most-once** (ordered when delivered, not durable across disconnects).
  - **GPS Locations (`location:update` -> `trip:location`):** Replaceable **latest-value semantics**. Accepted fixes (throttled by adaptive sender cadence of `3s`/`5s`/`10s` and server rate limits of `6/10s`) directly UPSERT the single volatile `live_locations` row under `FOR SHARE OF r, p`, update `last_seen_at`, and broadcast `trip:location` immediately (ADR-029; zero history table). On reconnect, clients fetch `GET /api/v1/trips/:id/state` or emit `trip:resync` — stale queued GPS fixes are NEVER replayed as current.
  - **Road Flares, Guide Pins & Safety Alerts:** **Durable event semantics**. Persisted to PostgreSQL BEFORE server acknowledges acceptance; tracked via UUID `idempotencyKey` and recovered on `trip:resync`. `event_receipts` (`DELIVERED`, `ACKNOWLEDGED`) follow after launch (ADR-023).

---

## 4. Geospatial Signal Processing & Mapping Requirements

1. **Accuracy & Plausibility Gates (`configs/geospatial.yaml`):**
   - `accuracyM <= 50`: high-confidence fix.
   - `50 < accuracyM <= 80`: accepted with degraded-accuracy UI badge.
   - `accuracyM > 80`: hold previous reliable fix pending a better sample (prevents indoor Wi-Fi highway teleports).
   - Reject future timestamps (`> +30s` clock skew), out-of-order `sequence`, and flag implausible speeds (`> 65 m/s`) as heuristic anomalies (never claim cryptographic anti-spoofing).
   - Suppress heading arrows when `speedMps < 1.5` or `headingDeg === null`.
2. **Distance & Routing Honesty:**
   - Default MVP displays Haversine great-circle separation explicitly labeled **`Direct distance`**.
   - Optional route polylines use a backend-proxied routing service (self-hosted OSRM/Valhalla or commercial provider with documented terms — NEVER hammer public demo OSRM from browser clients), cached per room and refreshed only after `> 250m` deviation + `120s` cooldown.
   - Every destination and Guide-Me pin includes a 1-tap `https://www.google.com/maps/dir/?api=1&destination=LAT,LNG` handoff.
3. **Tile Provider Abstraction (ADR-004):**
   - Tile style URL is injected via `NEXT_PUBLIC_MAP_STYLE_URL` (default OpenFreeMap for PoC/dev; swap cleanly to MapTiler Flex, Mapbox, or self-hosted Protomaps/OpenFreeMap for commercial SLA). Never bulk-scrape public OSM raster tiles.

---

## 5. Security, Anti-Stalking & Capacity Requirements

1. **Token & Short-Code Rules (ADR-007):**
   - `CONVOY` & `GUIDE_ME`: 6-char unambiguous lookup code (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, rate-limited 20/min/IP) + 192-bit invite URL.
   - `SAFE_TRIP`: **6-char short codes strictly disabled** in API AND PostgreSQL `CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL)`; 192-bit private token per guardian stored as keyed HMAC-SHA256 digest.
2. **Kill Room & Retention Transparency:**
   - Kill Room atomically revokes room/invites, disconnects sockets, and deletes `live_locations`, `road_flares`, and `guide_waypoints` from the active DB and scrubs remaining room data (full list: `TDD.md` §2.3). Privacy disclosures explicitly explain DB backup/WAL retention windows.
3. **Fan-Out Math & Initial Caps:**
   - For `N` senders broadcasting every `T` seconds: inbound `= N/T`, fan-out to other `N-1` participants `= N*(N-1)/T` (15 senders @ 3s = 5 in/s, 70 out/s; 30 senders @ 5s = 6 in/s, 174 out/s).
   - Launch with documented cap of **15 active senders per room**; broaden to 30 or 50–100 ONLY after passing bot load profiles in `reports/load_test_results.md`.

---

* **Invite links** carry the token in the URL fragment (`/join#t=…`), never in the path or query.
* **Hardening:** `trust proxy` configured via `TRUST_PROXY_HOPS` (`2` on Render for Cloudflare edge + LB; never `true`); per-IP room creation caps (`create_trip_per_ip_per_minute: 10` and `create_trip_per_ip_per_hour: 30` in `configs/trip_policy.yaml`); automatic release of never-connected non-creator seats (`room.never_connected_release_minutes: 10`); CORS locked to the web origin; `helmet`; Socket.IO `maxHttpBufferSize` 10 KB; per-socket limits on every client event (including 10-per-10s shared control-event limit); JWT verified with a pinned algorithm and participant status re-checked on each request and connect.
* **No stale replay by the transport:** `socket.io-client` buffers normal `emit` calls while disconnected. Send `location:update` with `socket.volatile.emit`, and leave server `connectionStateRecovery` disabled (it would replay missed location broadcasts).
* **Object-level checks:** every `flareId` / `pinId` in a client event must belong to the caller's room.
* **Carrier NAT:** many mobile users share one IP, so keep join limits generous and add a global failed-code circuit breaker.

---

## 6. Dependency License Audit

All core dependencies use OSI-permissive licenses (**MIT**, **Apache-2.0**, **BSD-3-Clause**, **ISC**, **PostgreSQL**):
Next.js (MIT), React (MIT), Tailwind CSS (MIT), MapLibre GL JS (BSD-3-Clause), Express (MIT), Socket.IO (MIT), Zod (MIT), Prisma ORM (Apache-2.0), PostgreSQL/PostGIS (PostgreSQL/GPL-2.0 server binary — no GPL library linked in app code), Expo SDK (MIT), Vercel AI SDK v7 (Apache-2.0, Phase 4), Vitest (MIT), Playwright (Apache-2.0). Zero AGPL dependencies permitted.
