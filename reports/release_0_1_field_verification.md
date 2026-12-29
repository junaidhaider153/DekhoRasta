# DekhoRasta Release 0.1 — Production Deploy & Live Device Verification (`reports/release_0_1_field_verification.md`)

**Date:** 2026-12-29 | **Ticket:** T1.10 | **Release:** `0.1` (`CONVOY` Launch MVP)  
**Privacy Note:** Zero PII, zero personal names, zero room identifiers, zero short codes, and zero raw coordinates recorded.

---

## 1. Production Deployment Architecture

| Layer | Live Endpoint / Region | Status |
| :--- | :--- | :---: |
| **Web Frontend** | `https://dekhorasta.vercel.app` (Vercel, Next.js 16.5.3 Turbopack) | **LIVE** |
| **Realtime & Control API** | `https://dekhorasta.onrender.com` (Render Free Web Service, Singapore `singapore`, Express 5 + Socket.IO 4.8.4 + Prisma 7.10.1) | **LIVE** |
| **Database & Geospatial** | Hosted Supabase PostgreSQL 16 + PostGIS 3.4 (`ap-southeast-1` Singapore, Session Pooler, Data API disabled, RLS enabled on all 9 tables) | **LIVE** |
| **Health & Security Baseline** | `/health/ready` (`database: ok`, `postgis: ok`), `helmet` headers, exact `CORS_ORIGIN`, policy-driven HTTP rate limiters, redacted `pino` logger, `/privacy`, `/manifest.webmanifest` | **VERIFIED** |

---

## 2. Live Device Verification Results

Tested on real devices over HTTPS against production (`dekhorasta.vercel.app` ↔ `dekhorasta.onrender.com` ↔ Supabase Singapore):

| Test Area | Observed Result | Status |
| :--- | :--- | :---: |
| **Two-participant `CONVOY` room sync** | Creating a convoy room, joining from a second device, and syncing live positions over `wss://` Socket.IO worked cleanly end-to-end | **PASS** |
| **Dual-age freshness badges** | Connection freshness (`receivedAt`) and GPS position age (`capturedAt`) tracked independently with server clock offset | **PASS** |
| **Road Flare bar GPS gating** | Flare buttons stayed cleanly gated until a valid GPS fix was active, preventing coordinate-less flare submissions | **PASS** |
| **Location Permission Denied guidance** | Blocking browser geolocation surfaced the platform-specific Android Chrome / iOS Safari recovery instructions cleanly | **PASS** |
| **Pre-deploy automated gates (T1.9)** | `45/45` unit tests, `20/20` live Supabase PostGIS integration tests, `2/2` Playwright mocked-GPS E2E tests, `15`-sender load test (`3,010/3,010` deliveries, `0` errors, `0` post-Kill rows), `/audit-security-privacy` (`5/5`), `/audit-geospatial` (`6/6`) | **PASS** |

---

## 3. Known Caveats Pending Follow-Up Field Runs

The following physical field checks remain open for upcoming outdoor drives (logged honestly per ADR-010):

1. **Outdoor 2-car motorway/road drive:** Multi-kilometre moving handover test (cellular tower transitions, sustained highway adaptive `3s`/`5s`/`10s` cadence, and controlled battery delta measurement for `reports/pakistan_field_qa.md`).
2. **iOS Safari physical device check:** End-to-end QR join, MapLibre WebGL2 rendering, and foreground geolocation verification on physical iOS Safari.
3. **OS Precise Location OFF toggle check:** Verify coarse-only (`> 500m`) OS location triggers and clears the `"Turn on Precise Location"` guidance banner on a physical device.
4. **Driver / passenger usability feedback (1–3 interviews):** Collect informal feedback on mounted-phone / passenger / split-screen convoy use and Road Flares during an outdoor drive.

---

## 4. Release 0.1 Verdict

- **Decision:** **RELEASE 0.1 LIVE (PASS WITH CAVEATS LOGGED ABOVE).**
- **UX follow-up queued immediately before T1.11 (`GUIDE_ME`):** Home active-trip resume card, duplicate-join guard, tap-any-car map distance callout + dashed line, header spacing/touch-target polish, and targeted web edge-case fixes.
