---
name: audit-geospatial
description: "Geospatial & delivery-semantics audit: verifies accuracy gates, latest-value GPS vs durable flares, direct-vs-road distance labeling, and foreground disclosures."
---
# /audit-geospatial — Geospatial & Realtime Semantics Audit

1. Confirm `location:update` uses UPSERT latest-value semantics and NEVER replays queued stale GPS fixes as current on reconnect.
2. Confirm `roadflare:create` persists to PostgreSQL BEFORE acknowledging `ACCEPTED`, uses UUID idempotency, and reconciles missed flares on `trip:resync`.
3. Confirm client enforces `50m`/`80m` accuracy handling, suppresses heading arrows `< 1.5 m/s`, and displays `LIVE` / `WEAK_SIGNAL` / `STALE` + exact `lastSeenAt`.
4. Confirm Haversine calculations are labeled `"Direct distance"` (not road distance) and routing proxies are never called on every GPS tick.
5. Confirm location uses `socket.volatile.emit`, heartbeats keep the old `capturedAt`, and a fix older than 60s shows `GPS not updating`.
6. Confirm Phase 1 web sender shows an explicit foreground-only notice and calls `clearWatch()` on cleanup.
