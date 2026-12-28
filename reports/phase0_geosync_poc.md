# Phase 0 Field Test — Gate G0 Report

Date: 2026-12-28 | Route: Indoor walk test (deployed HTTPS cellular test) | Commit: `5269949` | Never record names or raw coordinates.

Deployment under test:
- Web (`apps/web`): `https://dekhorasta.vercel.app/poc/map`
- API (`apps/api`): `https://dekhorasta.onrender.com` (Render Free Web Service, Singapore)

| Phone (model, OS, browser) | Carrier |
| :--- | :--- |
| A: Android smartphone, Android Chrome (cellular data) | Mobile cellular |
| B: iOS Safari — *Deferred (not tested in T0.6; tracked as early Phase 1 field validation caveat)* | N/A |

| Test | Android result | iOS result |
| :--- | :--- | :--- |
| Permission prompt & initial fix over HTTPS | **PASS** — Geolocation prompt appeared only after tapping "Share my location"; acquired live GPS fix over HTTPS. | Deferred (Phase 1 caveat) |
| Moving: marker glide & update responsiveness | **PASS** — Indoor walking between rooms produced smooth marker gliding. *(Outdoor road/highway update delay s deferred to Phase 1 multi-phone drive.)* | Deferred (Phase 1 caveat) |
| Parked / stationary hold stays LIVE and position current | **PASS** — Remained `LIVE` with zero false `"GPS not updating"` warnings. | Deferred (Phase 1 caveat) |
| GPS off shows `"GPS not updating"` | Covered in unit tests & `fake_drivers.mjs --freeze-gps`; physical toggle deferred to early Phase 1 field QA. | Deferred (Phase 1 caveat) |
| Screen locked / tab hidden | **PASS** — Reconnected and resumed cleanly on unlock. | Deferred (Phase 1 caveat) |
| Airplane mode toggle, reconnect, no old positions replayed | **PASS** — Short airplane-mode toggle reconnected cleanly and resumed gliding with no stale replay. | Deferred (Phase 1 caveat) |
| Switch to Google Maps | **EXPECTED WEB LIMITATION (ADR-001)** — Android Chrome evicted/closed the background WebGL tab under memory pressure when Google Maps opened in foreground. Empirically confirms Phase 1 foreground disclosure & split-screen guidance, and validates Phase 2 native companion sender. | Deferred (Phase 1 caveat) |
| Split screen | Deferred to early Phase 1 multi-phone road test. | n/a |
| Precise location off shows guidance | Deferred to early Phase 1 physical toggle test (logic covered by T0.4 unit tests). | Deferred (Phase 1 caveat) |
| Map smoothness, battery % start/end, minutes | Smooth WebGL rendering during indoor test; controlled battery % delta deferred to Phase 1 road drive (`RQ-01` — no battery claim published). | Deferred (Phase 1 caveat) |

### Driver Interviews (3 Drivers)
- Deferred (not yet conducted in T0.6); tracked as a required early Phase 1 validation item alongside iOS Safari, OS Precise Location toggle, and multi-phone outdoor road testing.

### Gate G0 Decision
**Gate G0 decision:** **GO (with caveats)**

**Reason:** Core live HTTPS geolocation, Socket.IO `wss://` sync, smooth MapLibre GL v6 marker gliding, stationary `LIVE` heartbeat behavior, screen-lock recovery, and airplane-mode reconnect without stale replay all passed on a real Android Chrome device over cellular data. The Google Maps app-switch WebGL tab eviction empirically validates ADR-001 (Phase 1 web stays strictly honest about foreground/split-screen use, and background `SAFE_TRIP` remains gated behind the Phase 2 native sender). Known caveats — iOS Safari testing, OS Precise Location toggle verification, multi-phone outdoor road drive, and 3 driver interviews — are explicitly logged for early Phase 1 field validation before public launch (`T1.10`).
