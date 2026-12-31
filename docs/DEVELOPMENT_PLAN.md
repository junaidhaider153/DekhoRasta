# Development Plan & Ticket Backlog — RastaLive (Solo Developer)

**Document Version:** 1.3 | **Date:** 2026-12-22  
**Workflow:** one ticket, one fresh Antigravity chat. Plan first (`/plan`), then implement, then `pnpm run gate`, test on a phone if it touches UI or GPS, commit with `[T#.#]`.

---

## 1. Delivery Tiers

| Priority | Scope | Tickets |
| :--- | :--- | :--- |
| **P0 · Prove** | Two real phones on one deployed map, go/no-go | `T0.0`–`T0.6` |
| **P0 · Release 0.1** | `CONVOY` with rooms, live map, flares, kill, expiry, privacy | `T1.1`–`T1.10` |
| **P0 · Release 0.2** | `GUIDE_ME` pins (completes the launch MVP) | `T1.11` |
| **P1** | Only what users ask for | `P1.1`–`P1.3` |
| **P2 / P3** | Native sender + `SAFE_TRIP`, pilot, AI | `T2.x`–`T4.x` |

Estimates are **focused full days** with Antigravity and are guesses, not commitments: about 4 days for Phase 0, 13.5 more to release 0.1 and 1.5 for release 0.2 (about 19 in total). At half days, double the calendar time.

## 2. Phase 0 — Prove It on Real Phones (about 4 days) · `/bootstrap`, `/phase-0-geosync-poc`

| Ticket | Days | Implementation steps | Done when |
| :--- | :---: | :--- | :--- |
| **T0.0** | 0.5 | (1) Node 24, `corepack enable`, Docker, `.env`. (2) `node scripts/check_consistency.mjs`, first git commit, push to a private repo (CI stays red until T0.1 commits the lockfile). (3) Spend 30 minutes trying two alternatives from PRD §6 on two phones; write three lines on what RastaLive does better | Check passes; you still want to build it |
| **T0.1** | 0.5 | (1) Scaffold `apps/api` (`@rastalive/api`, Express 5, `tsx`, `GET /health/live`) and `apps/web` (`@rastalive/web`, Next.js, TypeScript `~5.9`). (2) Add `dev`, `build`, `start`, `lint`, `typecheck`, `test:unit`, `test:integration` scripts (Vitest with `--passWithNoTests`). (3) Commit the lockfile. (4) Security headers in `next.config.ts` (`CLIENT_SPEC.md` §6a). (5) Deploy both empty apps per `DEPLOYMENT.md` §3–4; the API listens on `PORT ?? API_PORT` | `pnpm run gate` and `pnpm build` pass; both URLs load on a phone |
| **T0.2** | 0.5 | (1) Socket.IO on the API; join requires `POC_KEY` (phone gets it from `/poc/map#k=…`). (2) `location:update` → Zod → `trip:location` to others, in memory only. (3) Unit test for validation | Invalid payload and wrong key rejected |
| **T0.3** | 1 | (1) `/poc/map` using `CLIENT_SPEC.md` §5 with glide and both ages. (2) `scripts/fake_drivers.mjs` (`TESTING_STRATEGY.md`) | Three bots move on the map in your browser |
| **T0.4** | 1 | `lib/geoTracker.ts` per `CLIENT_SPEC.md` §3: cadence, accuracy gate, refresh-on-silence, volatile emit, wake lock, stop sharing | Cadence, accuracy and stale-position unit tests pass |
| **T0.5** | 0.25 | Deploy the PoC (`DEPLOYMENT.md` §3, PoC note) | Phone shares location over HTTPS |
| **T0.6** | 0.5 | Field test on Android Chrome and iOS Safari over mobile data: moving, parked, screen lock, GPS off, airplane mode 30s, switch to Google Maps, Android split screen. Ask 3 drivers how they would use it. Fill `reports/TEMPLATE_phase0_geosync_poc.md` | `reports/phase0_geosync_poc.md` written and **Gate G0** decided |

**Gate G0:** continue if live sync is usable and drivers accept mounted-phone, passenger or split-screen use. If they do not, stop before room UI and choose: (a) target only passenger/organiser use, or (b) spend up to 2 days on a spike of a thin Android background sender (Expo) and re-estimate.

## 3. Phase 1 — Launch MVP (about 15 days) · `/phase-1-web-mvp`

Do not share the public URL with real users before T1.10: purge, removal and privacy text must exist first.

| Ticket | Days | Implementation steps | Done when |
| :--- | :---: | :--- | :--- |
| **T1.1** | 0.5 | (1) `docker compose up -d postgres`, `pnpm db:init` (migration is shipped). (2) Prisma client + `adapter-pg`. (3) Integration test for CHECK, partial unique index, RLS | Constraint tests pass locally and in CI |
| **T1.2** | 2 | (1) Env + YAML config loader. (2) Session JWT (`jose`). (3) `POST /trips`, `/trips/preview`, `/trips/join`, `GET /:id/state`. (4) Roles from invite; capacity under `FOR UPDATE`; `SAFE_TRIP` → `403` | API tests incl. 16th sender rejected, cross-room `403` |
| **T1.3** | 2 | (1) Socket auth, `room:`/`participant:` channels, presence. (2) Guarded per-update `live_locations` UPSERT, `location:stop`, `trip:resync`, event limits. (3) Delete PoC channel, `/poc/map`, `POC_KEY` | Isolation, reconnect and no-offline-replay tests pass |
| **T1.4** | 2.5 | Web: create (tap map for destination), share link + QR, join with consent line, session persistence, live map, participant strip with distance from you, stop sharing, error states of `CLIENT_SPEC.md` §7 | Create on phone A, join on phone B, both move |
| **T1.5** | 1.5 | Flares end to end: persist before ack, idempotent retry, resolve, expiry, banner + sound/vibration, hold-to-send `EMERGENCY` | Duplicate send yields one row; offline send retries |
| **T1.6** | 1.5 | `purgeRoom()` for kill, complete, expiry; sweeper; 24h tombstone delete; Kill and end screens | Purge and race tests pass |
| **T1.7** | 1 | Leave, remove, rotate invites; creator controls in the UI | Removed user cannot rejoin |
| **T1.8** | 1 | Rate limits, caps, helmet, CORS, log redaction, anonymous event counters, `/privacy` from `PRIVACY_AND_TERMS_DRAFT.md`, favicon and manifest | Redaction test passes |
| **T1.9** | 1 | Playwright mocked-GPS flow; 15-sender bot run; `/audit-security-privacy`, `/audit-geospatial` | All green in CI; result in `reports/` |
| **T1.10** | 0.5 | Production deploy, real 2-car drive, fix blockers | **Release 0.1 live** |
| **T1.11** | 1.5 | Add `GUIDE_ME` to `enabled_modes`; guide pins (max 3, idempotent, 30-min TTL, expire) and Google Maps link with pause warning | `GUIDE_ME` flow works on phones: **release 0.2** |

**Weekly checkpoint:** if a ticket reaches twice its estimate, cut using `ROADMAP.md` §3 instead of extending.

## 4. After Launch (only what users ask for)

- **P1.1:** `DEMO` mode (`FR-10`), reusing the bot routes.
- **P1.2:** Delivered/acknowledged receipts and "Seen by N" (table and contract already exist).
- **P1.3:** Cached route line (`GET /:id/route`).

## 5. Phase 2 — Native Companion Sender & `SAFE_TRIP` · `/phase-2-native-safetrip`

- **T2.1:** Expo Development Build with `expo-location` + `expo-task-manager`, Android foreground service, iOS `Always` flow.
- **T2.2:** Connect to `apps/api`; battery telemetry; offline flare queue; force-quit notice.
- **T2.3:** Add `SAFE_TRIP` to `enabled_modes`; per-guardian links and revocation.
- **T2.4:** PostGIS anomaly evaluator, advisory wording only.
- **T2.5:** Guardian alerts (design a push-subscription table first) and `15`/`1122`/`130` helper sheet.
- **T2.6:** 30-minute locked-screen tests; `reports/phase2_native_matrix.md`.

## 6. Phase 3 — Pilot, Load & Optional PTT · `/phase-3-ptt-b2b-pilot`

- **T3.1:** 15/30/50 bot load tests (`reports/load_test_results.md`).
- **T3.2:** Highway battery and handover QA (`reports/pakistan_field_qa.md`).
- **T3.3:** Optional MicRelay push-to-talk, only if proven (ADR-009).
- **T3.4:** Pilot with 2 tour or van operators (`RQ-08`).

## 7. Phase 4 — Opt-In AI Co-Pilot · `/phase-4-ai-copilot`

- **T4.1–T4.4:** Read-only MCP server, bilingual status summaries, adversarial evals.

## 8. Antigravity Prompt for Each Ticket

> /plan Ticket T#.# from `docs/DEVELOPMENT_PLAN.md`. Read `AGENTS.md` and only the spec sections that ticket needs. List the files you will change, the tests you will add, and anything unclear. Wait for my approval. Then implement only this ticket, run `pnpm run gate`, and tell me what you could not verify and what I must test on a phone.

If it gets stuck: *"Stop. Explain the failing check, the root cause you can prove, and one fix."* If two attempts fail, revert and start a fresh chat with the error text.
