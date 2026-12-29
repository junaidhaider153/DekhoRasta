# DekhoRasta Load & Fan-Out Test Results (`reports/load_test_results.md`)

**Date:** 2026-12-29 | **Ticket:** T1.9 | **Harness:** `scripts/fake_drivers.mjs` (Phase 1 authenticated REST + HS256 JWT Socket.IO)  
**Privacy Note:** Synthetic loop coordinates only (`scripts/routes/sample.json`); zero PII, zero real user locations, zero secrets.

---

## 1. Test Environment

- **API Host:** Local `@rastalive/api` (Node.js `v24.19.0`, Express 5, Socket.IO `4.8.4`, Prisma `7.10.1` + `@prisma/adapter-pg`) on `http://127.0.0.1:4000`
- **Database:** Hosted Supabase PostgreSQL 16 + PostGIS 3.4 (`ap-southeast-1` Singapore, Session Pooler port `5432`, RLS enabled on all 9 tables)
- **Network Path:** Local machine (Pakistan) -> Local API -> Remote Supabase Singapore (`ap-southeast-1`) -> Local Socket.IO fan-out
- **Profile:** `15` authenticated `CONVOY` senders (`1 CREATOR` + `14 TRAVELER` joined via 192-bit invite token), `3000 ms` emit interval, `45 s` active streaming duration (`48.4 s` total measured window including provisioning & drain)

---

## 2. Measured 15-Sender Results (Launch Cap Gate)

| Metric | Measured Result | Target / Expectation | Status |
| :--- | :--- | :--- | :---: |
| **Active Authenticated Senders** | `15` (`1` Creator + `14` Travelers) | Launch cap = `15` (`configs/trip_policy.yaml`) | **PASS** |
| **Emit Interval / Duration** | `3000 ms` / `45 s` (`48.4 s` total) | `>= 30 s` sustained streaming | **PASS** |
| **Location Updates Sent (`volatile.emit`)** | `215` | Continuous `5 updates/s` room ingress | **PASS** |
| **Unique Updates Confirmed via Peer Broadcast** | `215 / 215` (`100.0%`) | `>= 99%` under healthy connection | **PASS** |
| **Total Peer Fan-Out Broadcasts Observed** | `3,010 / 3,010` (`215 × 14`, `100.0%`) | Zero dropped peer deliveries | **PASS** |
| **Connection Errors / `trip:error` / Disconnects** | `0` / `0` / `0` | `0` errors | **PASS** |
| **First-Peer Broadcast Latency (`p50` / `p95` / `p99` / `max`)** | `696 ms` / `767 ms` / `926 ms` / `1,019 ms` | Bounded; dominated by cross-region DB RTT | **PASS** |
| **All-14-Peer Fan-Out Latency (`p50` / `p95` / `p99` / `max`)** | `697 ms` / `769 ms` / `927 ms` / `1,021 ms` | `~1–2 ms` Socket.IO fan-out spread across 14 peers | **PASS** |
| **API Process RSS Memory (Before -> After)** | `121.7 MB` -> `126.4 MB` (`+4.7 MB`) | Stable footprint; no leak | **PASS** |
| **Bot Harness Peak Memory (RSS / Heap)** | `59.4 MB` / `12.1 MB` | Lightweight simulator | **PASS** |
| **Post-Run Atomic Kill Room (`action: "KILL"`)** | `killedCleanly: true`, `roomStatus: "KILLED"` | Room purged cleanly on exit | **PASS** |
| **Post-Kill `live_locations` & `road_flares` Row Count** | `0` / `0` (verified directly in Postgres) | Strictly `0` rows remaining | **PASS** |

---

## 3. Observations & Capacity Decision

1. **Zero-Drop 15-Sender Fan-Out:** All `215` guarded PostGIS `FOR SHARE OF r, p` location UPSERTs committed cleanly and fanned out to all `14` peers (`3,010 / 3,010` deliveries, `0` errors, `0` disconnects).
2. **Latency Breakdown:** First-peer latency (`p50 = 696 ms`) and all-14-peer fan-out latency (`p50 = 697 ms`, `p95 = 769 ms`) show only `~1–2 ms` of local Node/Socket.IO fan-out overhead; nearly the entire `~700 ms` is round-trip latency from the local dev workstation to Supabase Singapore (`ap-southeast-1`) for each guarded PostGIS transaction. In T1.10, deploying `apps/api` to **Render Singapore** co-locates the API in the same region as Supabase Singapore, eliminating this cross-region hop (to be re-measured post-deploy in T1.10/T3.1).
3. **Capacity Cap Verdict:** **15 active senders per CONVOY room is VERIFIED for Release 0.1.** Keep `convoy_max_senders: 15` in `configs/trip_policy.yaml` until 30-sender and 50-sender profiles are measured in Phase 3 (`T3.1`).
