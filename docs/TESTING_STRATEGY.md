# Testing, Field QA & Acceptance Strategy — RastaLive

**Document Version:** 1.3 | **Date:** 2026-12-22  
**Non-Negotiable Rule (ADR-010):** *No battery-drain figure, GPS accuracy threshold, sync latency, or capacity cap is published without repeatable measured evidence recorded in `reports/`.*

---

## 1. Testing Pyramid & Tooling

| Layer | Coverage | Tooling | Runs In CI? |
| :--- | :--- | :--- | :---: |
| **Static & Invariant Gate** | Antigravity rules/skills, Prisma 7/PostGIS rules, `SAFE_TRIP` short-code ban, ESLint, `tsc --noEmit` | `check_consistency.mjs`, ESLint, TypeScript | Yes (Every PR) |
| **Unit: Geospatial** | Haversine distance, point-to-line distance, `50m`/`80m` accuracy gate, adaptive cadence, heading suppression `< 1.5 m/s`, sequence monotonicity | Vitest | Yes (Every PR) |
| **Unit: Security** | 6-char unambiguous code alphabet, 192-bit token entropy, HMAC-SHA256 digest verification, role permission matrix, idempotency | Vitest | Yes (Every PR) |
| **API & DB Integration** | Create/join/invite/remove/Kill Room, PostgreSQL `chk_safe_trip_no_short_code` violation, partial unique active short code, PostGIS `ST_Distance`, TTL purge job | Vitest + Supertest + Test PostGIS | Yes (CI Postgres) |
| **Realtime Integration** | Socket.IO room isolation, `location:update` latest-value fan-out, reconnect `trip:resync`, durable flare persistence, duplicate `idempotencyKey`, resolve (`event_receipts` after launch) | Vitest + `socket.io-client` | Yes |
| **Browser E2E** | Create `CONVOY`/`GUIDE_ME` -> simulated senders join -> move markers -> drop Guide pin -> fire Road Flare -> Kill Room revokes viewers | Playwright (mocked geolocation) | Yes (PR/Nightly) |
| **Load & Fan-Out** | 15-sender and 30-sender rooms (later 50–100); burst flares, reconnect storms, mixed churn | `scripts/fake_drivers.mjs` | Pilot Gate |
| **Mobile & Highway Field QA** | Physical Android Chrome & iOS Safari on M-3 (Lahore–Faisalabad), M-4, M-2, and urban streets | Physical devices + multi-carrier SIMs | Release Gate |
| **Phase 2 Native Background** | 30-min+ locked-screen pocket run, app switch (WhatsApp/phone call), OS permission downgrade, force-quit recovery | Physical Android 13–15 + iOS | Phase 2 Gate |

---

## 2. Mandatory Automated Security & Delivery Test Cases

1. **Safe Trip Short-Code Ban (API + DB):**
   - Until Phase 2, `POST /api/v1/trips` with `mode: "SAFE_TRIP"` MUST return `403 MODE_NOT_AVAILABLE`; afterwards it MUST return `shortCode: null`.
   - Raw SQL `INSERT` into `trip_rooms` with `mode = 'SAFE_TRIP'` and `short_code = 'ABC123'` MUST fail with PostgreSQL check-constraint error `23514` (`chk_safe_trip_no_short_code`).
2. **Cross-Room Isolation:**
   - Participant JWT issued for Room A MUST receive `403 FORBIDDEN` on `GET /api/v1/trips/<RoomB>/state`, `DELETE /api/v1/trips/<RoomB>/participants/<pid>`, and Socket.IO handshake for Room B.
3. **Kill Room Atomic Purge & Rejoin Block:**
   - Calling `POST /api/v1/trips/:id/end { action: "KILL" }` MUST disconnect all sockets, delete all `live_locations`, `road_flares`, and `guide_waypoints` rows for that room, revoke all `trip_invites`, and return `410 TRIP_ENDED` on subsequent state or join attempts.
4. **Flare Durability & Idempotency:**
   - Re-sending `roadflare:create` twice with the same `idempotencyKey` creates exactly ONE row in `road_flares` and returns the same `flareId`.
   - A client that disconnects before a flare is sent and reconnects via `trip:resync` receives the missed active flare from PostgreSQL, while NEVER seeing old queued GPS fixes rendered as `LIVE`.
5. **Log Redaction Test:**
   - Inspect structured log output during `location:update`, `POST /trips`, and `POST /trips/join` -> assert zero occurrences of `lat`, `lng`, `sessionToken`, or raw `inviteToken`.

---

6. **Membership:** a removed user cannot rejoin with the old code or link; a client requesting `GUIDE` through a general link is rejected.
7. **Reload:** same participant after reload, and the next fix is accepted.
8. **Purge & removal race:** a location update UPSERT sent concurrently with Kill Room OR `DELETE /participants/:pid` leaves zero `live_locations` rows for the purged/removed participant, and `DELETE /participants/:pid` returns a valid `rotatedInvite` to the creator.
9. **Parked phone:** stays `LIVE` for 2 minutes with no movement.
11. **Frozen GPS:** heartbeats with an old `capturedAt` render `GPS not updating`, never a current position.
12. **Offline replay:** 30s disconnect, then reconnect: the server receives no buffered fixes.
13. **Stop sharing:** the row is deleted and no late UPSERT restores it.
14. **Object isolation:** resolving or expiring another room's flare/pin returns `FORBIDDEN`.
10. **Schema guard:** CHECK, partial unique index and RLS still exist after all migrations.

---

### Fake-driver bots (`scripts/fake_drivers.mjs`, built in T0.3)
One Node script using `socket.io-client`: `--drivers 3 --route scripts/routes/sample.json --interval 3000`, with `--freeze-gps` and `--drop 30` switches. It is your solo test partner from day 3, the 15/30-sender load test, and later the base of the demo mode. Refuse to run against production unless `--allow-prod` is passed.

## 3. Pakistan Field QA & Controlled Battery Protocol

### 3.1 Target Field Corridors
- **Lahore–Faisalabad (M-3)** and **Faisalabad–Multan (M-4):** Evaluate cellular handovers, dead-zone staleness badges, pending flare retry, and reconnect time.
- **Lahore–Islamabad (M-2):** Multi-hour stability, WebGL tile caching, and battery delta.
- **Urban Faisalabad / Lahore Streets:** `GUIDE_ME` pin accuracy, urban GPS drift, stop false-positive calibration (`RQ-02`, `RQ-03`), and OpenFreeMap vs. Google Maps POI handoff (`RQ-07`).

### 3.2 Controlled Battery Measurement Protocol (`RQ-01`)
Measure battery delta across **repeated controlled runs** (never publish `%/hour` from a single trial), comparing:
1. Baseline (tracking off, screen on vs. off)
2. High-accuracy foreground web (`watchPosition` + MapLibre)
3. Adaptive foreground web (`3s/5s/10s` cadence + Screen Wake Lock)
4. Phase 2 Native background sender (screen locked in pocket)

Record device model, OS/browser version, screen brightness, carrier, ambient temperature context, route segment, and start/end battery % in `reports/pakistan_field_qa.md`. Retain only anonymized aggregate metrics — never commit personal GPS traces to git.
