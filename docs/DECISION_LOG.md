# Architecture Decision Log (ADRs) — RastaLive

**Version:** 1.4 | **Date:** 2026-12-22  
Preserves `ADR-001` through `ADR-010` from the consolidated RastaLive Blueprint v1.1 and adds verified December 2026 engineering ADRs `ADR-011` through `ADR-014`.

| ADR | Decision | Status | Revisit Trigger |
| :--- | :--- | :--- | :--- |
| **ADR-001** | **Hybrid Honest Platform:** Zero-install Next.js web viewer + foreground web sender in Phase 1; Expo Native Companion Sender in Phase 2 before locked-screen `SAFE_TRIP` claims. | Accepted v1.0 | If W3C/browsers ship standard background Geolocation for PWAs. |
| **ADR-002** | **One Ephemeral Trip-Room Engine** supporting `CONVOY`, `GUIDE_ME`, and `SAFE_TRIP` modes over shared lifecycle & identity infrastructure. | Accepted v1.0 | If usability research (`RQ-10`) shows `SAFE_TRIP` warrants a distinct standalone app/brand. |
| **ADR-003** | **Map-Native Signals Only (Anti-Bloat):** Structured Road Flares + temporary Guide-Me pins; NO general chat rooms, photo feeds, social profiles, or carpool marketplace. | Accepted v1.0 | Validated user demand + moderation/storage budget for single auto-deleting landmark pin photo. |
| **ADR-004** | **MapLibre GL JS `^6.23.0` used directly (wrapper removed in v1.1) + configurable OpenFreeMap tiles** + cached routing proxy + 1-tap Google Maps deep-link. | Accepted PoC | If Phase 0 low-end Android testing (`RQ-05`) shows unacceptable WebGL performance or lack of WebGL2 -> list view first, Leaflet if demand justifies it. |
| **ADR-005** | **Server-Authoritative Node.js + Express 5 + Socket.IO 4.8.4** modular monolith (over full-mesh WebRTC or unmediated client broadcast); Redis deferred until multi-node scaling. | Accepted v1.0 | Measured fan-out or multi-instance HA requires `@socket.io/redis-adapter` (on private/protected Redis). |
| **ADR-006** | **PostgreSQL 16 + PostGIS 3.4 with latest-location-only UPSERT (`live_locations`)**; zero permanent `location_history` table for consumer ephemeral rooms. | **Non-negotiable** | Never relaxed for consumer ephemeral rooms. |
| **ADR-007** | **6-char short lookup codes ONLY for `CONVOY`/`GUIDE_ME`**; **`SAFE_TRIP` enforces 192-bit HMAC-SHA256 private tokens** (backed by PostgreSQL `CHECK` constraint). | **Non-negotiable** | Never relaxed. |
| **ADR-008** | **Adaptive GPS cadence (`3s/5s/10s`), `50m/80m` accuracy gate, and `requestAnimationFrame` marker glide** decoupled from true `lastSeenAt` freshness badges. | Provisional | Calibrate thresholds via urban & M-2/M-3 highway field tests (`RQ-01`, `RQ-02`). |
| **ADR-009** | **Defer optional convoy voice to Phase 3 Push-to-Talk bursts** (potentially reusing proven MicRelay WebRTC components); never always-on group calls. | Accepted v1.0 | Only after MicRelay PTT module is field-proven and separate highway voice tests pass. |
| **ADR-010** | **Evidence-First Claims:** Publish ONLY field-measured battery, latency, accuracy, and dead-zone recovery numbers; frame anomalies as advisory, never certified emergency dispatch. | **Non-negotiable** | Never relaxed. |
| **ADR-011** | **Pin Verified Dec 2026 Stack:** Node 24.x (floor 24.11), TS `~5.9`, Next.js `>=16.5.3`, Express `5.x`, Socket.IO `^4.8.4`, Prisma `~7.10.1` (NOT 8.0-rc), Zod `^4.6.0`, MapLibre `^6.23.0`. | Accepted v1.0 | Scheduled LTS/security updates or Prisma 8 GA release. |
| **ADR-012** | **Embed PostGIS extension, spatial GIST index, active short-code partial unique index, and `SAFE_TRIP` CHECK constraint into initial Prisma 7 migration via `pnpm db:init`.** | Accepted v1.0 | Never mount raw SQL into Postgres `docker-entrypoint-initdb.d`. |
| **ADR-013** | **Dual Delivery Semantics:** Latest-value non-replayed GPS vs. write-before-ack persisted Road Flares & Guide Pins with UUID idempotency and `event_receipts`. | **Non-negotiable** | Never apply one delivery/retry policy to both GPS and flares. |
| **ADR-014** | **Phase 4 Post-MVP AI Trip Co-Pilot uses Apache-2.0 Vercel AI SDK 7 + read-only MCP tools**; disabled by default (`configs/agent.yaml`); zero autonomous emergency dispatch or room mutation. | Accepted Phase 4 | Phase 2 Native `SAFE_TRIP` completed and privacy review signed off. |
| **ADR-015** | **Invite tokens live in URL fragments**; roles are derived from invite purpose; removal rotates credentials. | Accepted v1.1 | Never relaxed. |
| **ADR-016** | **`SAFE_TRIP` is not creatable until Phase 2** (`enabled_modes`). | Accepted v1.1 | Native sender passes locked-screen tests. |
| **ADR-017** | **One `purgeRoom()`** for kill, complete and expiry; 24h scrubbed tombstone, then hard delete. | Accepted v1.1 | Legal retention requirement. |
| **ADR-018** | **PWA = manifest only**; no caching service worker. | Accepted v1.1 | A concrete offline need. |
| **ADR-019** | **Deny-by-default Row Level Security** on all tables. | Accepted v1.1 | Never relaxed. |
| **ADR-020** | **API runs with `tsx`** in development and production (no compile step). | Accepted v1.1 | Startup or memory cost matters: bundle with `tsup`. |
| **ADR-021** | **Connection age and position age are separate** (`receivedAt` vs `capturedAt`). Heartbeats never refresh position age. | Accepted v1.3 | Never relaxed. |
| **ADR-022** | **Location is sent volatile; no Socket.IO connection state recovery.** | Accepted v1.3 | Never relaxed. |
| **ADR-023** | **Flare receipts move after launch** (table and contract stay). Launch shows `Sent` / `Failed`. | Accepted v1.3 (reversible) | Field users ask "did they see it?" |
| **ADR-024** | **Load and solo testing use Node Socket.IO bots**, not k6. | Accepted v1.3 | A need for load beyond what one machine of bots can produce. |
| **ADR-025** | **`CONVOY` ships first (release 0.1); `GUIDE_ME` follows (0.2).** | Accepted v1.3 (reversible) | Early users want guiding more than convoys. |
| **ADR-026** | **Web on Vercel (or Netlify); Socket.IO API on one persistent host** (Railway). | Accepted v1.4 | One instance is no longer enough, or a serverless design with Redis becomes worth the work. |
| **ADR-027** | **Brand Rename (`RastaLive` → `DekhoRasta`):** User-facing product branding, UI copy, HTML metadata, and public documentation use **DekhoRasta**; internal workspace package scopes (`@rastalive/api`, `@rastalive/web`, `@rastalive/contracts`) and deploy filter commands stay unchanged to avoid breaking builds, CI, or consistency checks. | Accepted (Post-G0) | Only if a later major refactor intentionally renames internal package scopes. |
