---
trigger: glob
globs: "apps/web/**/*, apps/api/src/modules/location/**/*, apps/api/src/modules/guardian/**/*, packages/contracts/**/*, configs/geospatial.yaml"
description: "Foreground GPS honesty, adaptive cadence, accuracy gates, and dual delivery semantics."
---
# Geospatial, GPS & Delivery Semantics Rules

1. **Foreground Browser Honesty (ADR-001):** Phase 1 web senders MUST call `navigator.geolocation.clearWatch()` on unmount/end, feature-detect Screen Wake Lock (`navigator.wakeLock`), and display a visible notice that browser tracking pauses when the screen locks or tab hides. NEVER market Phase 1 web tracking as locked-screen safety.
2. **Dual Delivery Semantics:**
   - GPS fixes (`location:update`) use **latest-value semantics** (UPSERT single rolling row in `live_locations`; NEVER replay stale queued GPS positions as current after reconnect).
   - Road Flares (`roadflare:create`), Guide-Me Pins (`guidepin:create`), and Safety Alerts use **durable event semantics** (persist to PostgreSQL BEFORE emitting acceptance, stable UUID `eventId`, idempotency key, `trip:resync` recovery; receipts after launch).
3. **Accuracy & Freshness Honesty:** Gate fixes above `80m` accuracy (hold last reliable fix); suppress noisy heading arrows below `1.5 m/s`; always display exact freshness state (`LIVE <15s`, `WEAK_SIGNAL 15-60s`, `STALE >60s` with `lastSeenAt`).
4. **Direct vs. Road Distance:** Always label Haversine calculations as `"Direct distance"`; compute route-aware gaps only when a cached route polyline exists. Never call routing APIs per GPS fix.
5. **Advisory Anomalies Only:** Automated off-route (`>500m` for `>45s`) and stop (`<40m` for `>5min`) alerts MUST be framed as `"Possible anomaly — check in"`, NEVER as confirmed emergencies.
6. **Two ages:** connection = `receivedAt`, position = `capturedAt`; show `GPS not updating` when the fix is >60s old. Use `socket.volatile.emit` for location.
7. **Sending:** timer-driven heartbeat every 10s when still; resume `sequence` after reload; use server time offset for `capturedAt` and freshness.
