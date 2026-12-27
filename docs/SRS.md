# Software Requirements Specification (SRS) — RastaLive

**Document Version:** 1.3 | **Date:** 2026-12-22 | **Style:** IEEE 830 / ISO 29148  
**Scope:** Covers Phase 0 (Geo-Sync PoC), Phase 1 (Web MVP: `CONVOY` + `GUIDE_ME`), Phase 2 (Native Sender + `SAFE_TRIP`), Phase 3 (Load/Field Pilot & Optional PTT), and Phase 4 (Post-MVP Opt-In AI Co-Pilot).

---

## 1. Functional Requirements (`FR`)

### 1.1 Trip Room Lifecycle & Invitations (`FR-ROOM`)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-01** | Creator creates an ephemeral trip room selecting mode (`CONVOY`, `GUIDE_ME`, `SAFE_TRIP`), title, optional destination, and TTL (`1–24h`, default `4h`). | P0 | P1 | `SAFE_TRIP` returns `403 MODE_NOT_AVAILABLE` until Phase 2. Returns `roomId`, `sessionToken`, 192-bit `inviteUrl` (HMAC-hashed at rest), QR payload, and 6-char `shortCode` (ONLY for `CONVOY`/`GUIDE_ME`; strictly `null` for `SAFE_TRIP`). |
| **FR-02** | Zero-install participant join via HTTPS invite link, QR code, or allowed 6-char code with display name (`1–40` chars) and role. | P0 | P1 | No account creation required; validates rate limits and expiry; issues room-scoped participant JWT + initial `TripSnapshot`. |
| **FR-07** | Travelers view server-verified live viewer count (and individual guardian names in `SAFE_TRIP`). | P0 | P1/P2 | Presence updates broadcast accurate `viewerCount`; hidden/silent viewing is impossible. |
| **FR-08** | Authorized creator/traveler can immediately **Kill Room** or mark trip **Completed**. | P0 | P1 | Kill atomically marks `KILLED`, revokes all invites, disconnects sockets, deletes `live_locations`/`road_flares`/`guide_waypoints`, and blocks all rejoins (`410`). |
| **FR-13** | Scheduled TTL worker automatically expires overdue rooms and purges active coordinates, flares, and pins. | P0 | P1 | Rooms past `expires_at` transition to `EXPIRED`; active location rows are deleted automatically. |

| **FR-15** | Join preview shows mode, title and expiry before joining. | P0 | P1 | `POST /trips/preview` accepts exactly one credential and returns nothing else. |
| **FR-16** | A page reload restores the same participant. | P0 | P1 | No duplicate member; later GPS fixes are accepted. |
| **FR-17** | Removed members cannot return with old credentials. | P0 | P1 | Removal rotates the short code and general invite. |
| **FR-18** | Server derives role from the invite. | P0 | P1 | Clients can request only `TRAVELER` or `VIEWER`. |
| **FR-19** | Participants can leave a room. | P0 | P1 | Their location is deleted and others are notified. |
| **FR-20** | Devices without WebGL2 get a list view. | P1 | P1 | Participants, direct distance and freshness shown without a map. |
| **FR-21** | A participant can stop and resume sharing without leaving. | P0 | P1 | `location:stop` deletes their latest row and removes their marker for everyone. |
| **FR-22** | Position age is shown separately from connection state. | P0 | P0/P1 | With GPS off but socket connected, the marker shows `GPS not updating` within 60s. |
| **FR-23** | Incoming flares are noticeable without looking closely. | P0 | P1 | Banner + sound (after a user gesture) + vibration where supported; `EMERGENCY` requires press-and-hold to send. |
| **FR-24** | Imprecise location is explained, not silently dropped. | P0 | P0/P1 | Fixes over 500m show "Turn on Precise Location" steps. |
| **FR-25** | Invite survives in-app browsers and reloads before joining. | P0 | P1 | "Copy link" still contains the token; reload on `/join` keeps it. |
| **FR-26** | Privacy and terms shown before the first share. | P0 | P1 | One-screen notice with link to `/privacy`; no location read before the user taps Share. |

### 1.2 Live Map, Geospatial Gaps & Map-Native Signals (`FR-MAP`)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-03** | Multi-user live map renders 2–15 simultaneous authorized participants with vehicle icons, smooth glide, heading (`>= 1.5 m/s`), and freshness badges. | P0 | P0/P1 | Every marker displays `LIVE` (<15s), `WEAK_SIGNAL` (15–60s), or `STALE` (>60s) with exact `lastSeenAt`. |
| **FR-04** | System displays direct pairwise distance (Haversine, labeled `"Direct distance"`) and optional route-aware gaps when cached route polyline exists. | P0 | P1 | Direct distance matches Haversine unit tests (`+/- 1m`); routing API is NEVER called per GPS tick. |
| **FR-05** | Participants send 1-tap structured Road Flares (`CHAI`, `FUEL`, `PUNCTURE`, `TRAFFIC`, `WAIT_UP`, `REACHED`, `EMERGENCY`). | P0 | P1 | Persisted to Postgres BEFORE ack; UUID idempotency blocks duplicates; expires after 15 min (`EMERGENCY`: 60 min); sender or creator can resolve. `DELIVERED`/`ACKNOWLEDGED` receipts are after launch (P1.2). |
| **FR-06** | Designated Guide places temporary directional Guide-Me pins (`<= 40` chars, max 3 active per room) and expires them when passed. | P0 | P1 | Pin appears on all connected room clients; 4th active pin rejected (`409 PIN_LIMIT_REACHED`) until an older pin expires or is cleared. |
| **FR-09** | Destination and every Guide-Me pin provide a 1-tap `"Open in Google Maps"` deep-link. | P0 | P1 | Generates standard `https://www.google.com/maps/dir/?api=1&destination=LAT,LNG` link without paid JS SDK dependency. |
| **FR-10** | *(After launch)* Built-in 3-car M-2 motorway simulator mode (visibly labeled `DEMO`) enables solo evaluation without driving. | P1 | P1 | Simulated vehicles move smoothly, show live distance gaps, and fire sample flares with zero database pollution in preview mode. |

### 1.3 Phase 2 Native Background GPS & Safe Trip Guardian (`FR-SAFE`)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-11** | Expo Native Companion Sender streams adaptive GPS with locked screen via Android Foreground Service and iOS Always permission. | P1 | P2 | Passes 30-minute locked-screen pocket tests on physical Android & iOS; discloses force-quit behavior honestly. |
| **FR-12** | `SAFE_TRIP` issues individually revocable 192-bit guardian links and runs advisory PostGIS off-route (`>500m` for `>45s`), stop (`<40m` for `>5min`), low-battery (`<12%`), and signal-loss (`>90s`) checks. | P1 | P2 | Alerts framed strictly as `"Possible anomaly — check in"`; Pakistan `15`/`1122`/`130` shortcuts are manual `tel:` helpers only. |

### 1.4 Phase 4 Post-MVP Opt-In AI Co-Pilot (`FR-AI`)
| ID | Requirement | Priority | Phase | Acceptance Criteria |
| :--- | :--- | :---: | :---: | :--- |
| **FR-14** | Optional Vercel AI SDK 7 + read-only MCP Co-Pilot provides bilingual (English/Urdu/Roman Urdu) guardian status summaries and false-alarm context. | P2 | P4 | Disabled by default (`configs/agent.yaml`); read-only tools only; abstains when stale; zero autonomous dispatch or room mutation. |

---

## 2. Non-Functional Requirements (`NFR`)

| ID | Category | Specification | Verification Method |
| :--- | :--- | :--- | :--- |
| **NFR-01** | Privacy | Latest-location-only storage (`live_locations` UPSERT); zero `location_history` table; zero `lat`/`lng`/tokens in logs; explicit backup/WAL retention disclosure. | Automated schema check + log redaction test |
| **NFR-02** | Security | `SAFE_TRIP` short-code DB `CHECK` constraint; 192-bit HMAC invite digests; server-derived JWT identity; cross-room isolation; IP & per-socket rate limits. | Adversarial integration tests (`tests/integration/security.test.ts`) |
| **NFR-03** | Reliability | Exponential-backoff reconnect + `trip:resync` snapshot + durable flare recovery; stale queued GPS never replayed as current. | Socket.IO reconnect & flare recovery tests |
| **NFR-04** | Bandwidth & Battery | Compact `< 250B` location JSON; adaptive 3s/5s/10s transmission; controlled physical battery testing before publishing %/hr metrics. | Wire payload test + physical multi-run highway QA |
| **NFR-05** | Scalability | Verified cap of 15 active senders at Phase 1 launch; broaden to 30 or 50–100 ONLY after passing the bot load profile. | Socket.IO bot load test (`scripts/fake_drivers.mjs`) (`reports/load_test_results.md`) |
| **NFR-06** | Compatibility | Current & previous major versions of Android Chrome, iOS Safari, and Desktop Chrome/Edge; low-end Android WebGL check in Phase 0. | Physical device matrix (`reports/phase0_geosync_poc.md`) |
| **NFR-07** | Maintainability | Strict TypeScript `~5.9`, shared `@rastalive/contracts` Zod 4 schemas, Prisma 7 migrations, CI quality gate green on every PR. | GitHub Actions CI |
| **NFR-08** | Privacy (URLs) | Invite tokens travel only in URL fragments and request bodies. | E2E assertion on request URLs |
| **NFR-09** | Data access | Row Level Security enabled on every table. | Integration test on `pg_class` |
| **NFR-10** | Driver safety | Core actions while moving are one tap, targets `>= 52px`, no typing required. | UI review + field test |
| **NFR-11** | Abuse and cost | Caps on active rooms, viewers, payload size and request rates; `TRIP_CREATION_DISABLED` switch. | Integration tests |
| **NFR-12** | Mobile data | Measure MB per hour (tiles + socket) before launch; publish nothing unmeasured. | Field test report |

---

## 3. Requirements Traceability Matrix

| Req ID | Module (`docs/TDD.md`) | Schema / Contract | Primary Test Suite |
| :--- | :--- | :--- | :--- |
| FR-01, FR-02, FR-13 | `modules/trip-room/`, `modules/invitation/` | `trip_rooms`, `trip_invites`, `CreateTripBodySchema` | `tests/integration/trips.test.ts` |
| FR-03, FR-04 | `modules/location/`, `LiveTripMap.tsx` | `live_locations`, `LocationUpdatePayloadSchema`, `geo.ts` | `tests/unit/geo.test.ts`, Phase 0 physical test |
| FR-05 | `modules/flare/`, `FlareBar.tsx` | `road_flares`, `RoadFlareCreatePayloadSchema`, `RoadFlareResolvePayloadSchema` (`event_receipts` after launch) | `tests/integration/flares.test.ts` |
| FR-06, FR-09 | `modules/guide-waypoint/`, `GuidePinDrawer.tsx` | `guide_waypoints`, `GuidePinCreatePayloadSchema` | `tests/integration/guide_pins.test.ts` |
| FR-15 – FR-19 | `modules/participant/`, `modules/invitation/`, `CLIENT_SPEC.md` | `PreviewTripBodySchema`, `JoinTripBodySchema`, `invite_id` | `tests/integration/membership.test.ts` |
| FR-21 – FR-26 | `modules/location/`, `lib/geoTracker.ts`, `join/page.tsx`, `/privacy` | `LOCATION_STOP`, `isPositionStale`, `RoadFlareResolvePayloadSchema` | `tests/e2e/`, Phase 0 field test |
| FR-07, FR-08, NFR-02 | `modules/trip-room/purgeRoom.ts` | `chk_safe_trip_no_short_code`, `room_audit_events`, `RemoveParticipantResponseSchema` | `tests/integration/security_kill.test.ts` |
| FR-10 | `apps/web/src/lib/simulator.ts` | `DEMO` badge UI contract | `tests/e2e/convoy_flow.spec.ts` |
| FR-11, FR-12 | `apps/mobile-sender/`, `modules/guardian/` | `safety_alerts`, PostGIS `ST_Distance` | Physical 30-min pocket test + PostGIS test |
