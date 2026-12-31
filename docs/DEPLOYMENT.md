# Deployment & Operations — DekhoRasta

**Document Version:** 2.0 | **Date:** 2026-12-31 | Free-tier limits and retention policies can change; verify provider dashboards before scaling.

Internal workspace packages retain the `@rastalive/*` scope (ADR-027); all user-facing branding and live services use **DekhoRasta** (`dekhorasta`).

---

## 1. Production Architecture & Hosting Stack

| Component | Host / Tier | Live Target | Region & Notes |
| :--- | :--- | :--- | :--- |
| Web Frontend (`apps/web`) | **Vercel Hobby** | `https://dekhorasta.vercel.app` | Global CDN; non-commercial Hobby tier; runtime logs retained 1 hour |
| API + Socket.IO (`apps/api`) | **Render Free** (`dekhorasta`) | `https://dekhorasta.onrender.com` | Singapore; single Node 24 process; ~15 min idle sleep (ADR-028); logs retained 7 days |
| Database (`database/prisma`) | **Supabase Free** | Managed PostgreSQL 16 + PostGIS 3.4 | Singapore (`ap-southeast-1`); Data API disabled; no automatic daily backups; logs retained 1 day |
| Vector Map Tiles | **OpenFreeMap** | `https://tiles.openfreemap.org/styles/liberty` | Configurable via `NEXT_PUBLIC_MAP_STYLE_URL`; no commercial SLA |

**Why the API runs on a stateful Node host instead of Vercel Functions (ADR-026).** `apps/api` holds Socket.IO room presence, sliding-window rate limits, and real-time broadcasts in one process. Serverless functions enforce hard execution limits and split rooms across instances unless redesigned around Redis. Keeping Render and Supabase co-located in Singapore minimizes round-trip latency for both database queries and Pakistan users.

---

## 2. Database Setup (Supabase Free — PostgreSQL + PostGIS)

1. **Create the project:** Provision a Supabase Free project in **Singapore (`ap-southeast-1`)**.
2. **Enable PostGIS:** In the Supabase Dashboard, open **Database -> Extensions** and enable `postgis` in the `public` schema.
3. **Disable the Supabase Data API:** Open **Project Settings -> Data API** and turn the Data API **off**. DekhoRasta connects strictly through `@rastalive/api` over PostgreSQL—never directly from browsers via PostgREST.
4. **Choose the right connection string (`DATABASE_URL`):**
   - Use the **Session pooler** connection string on **port `5432`** (`...pooler.supabase.com:5432/postgres`), which supports IPv4 (required by Render) and preserves session-level features needed by Prisma migrations and advisory locks.
   - Do **not** use the **Transaction pooler** on port `6543` for `DATABASE_URL`—Prisma `migrate deploy` fails on transaction-mode pooling.
   - A direct connection (`db.<project-ref>.supabase.co:5432`) also supports migrations if your runner has IPv6 connectivity, but Session pooler (`5432`) works uniformly across local dev, GitHub Actions, and Render.
   - Do **not** append `?schema=public`; Prisma 7's `@prisma/adapter-pg` passes the URL directly to `pg`.
5. **Generate client & apply forward migrations:**
   ```bash
   pnpm db:generate
   pnpm db:deploy
   ```
   - Always use `pnpm db:deploy` (`prisma migrate deploy`) against Supabase. **Never** run `prisma migrate dev` or accept a Prisma reset prompt against a shared/production database.
   - Never edit an already-applied migration or drop `uq_active_trip_short_code` / `chk_safe_trip_no_short_code`.
6. **Verify Row Level Security (RLS) on all 10 tables:**
   Every application table enforces deny-by-default RLS (`ENABLE ROW LEVEL SECURITY` with zero permissive policies, ADR-019):
   `trip_rooms`, `trip_participants`, `trip_invites`, `live_locations`, `road_flares`, `guide_waypoints`, `safety_alerts`, `push_subscriptions`, `event_receipts`, `room_audit_events`.

   Verify in the Supabase SQL Editor (all 10 rows must return `rowsecurity = true`):
   ```sql
   SELECT tablename, rowsecurity
   FROM pg_tables
   WHERE schemaname = 'public'
     AND tablename IN (
       'trip_rooms', 'trip_participants', 'trip_invites', 'live_locations',
       'road_flares', 'guide_waypoints', 'safety_alerts', 'push_subscriptions',
       'event_receipts', 'room_audit_events'
     )
   ORDER BY tablename;
   ```
   Running `pnpm run test:integration` also verifies all 10 RLS flags, PostGIS `ST_Distance`, `chk_safe_trip_no_short_code`, and `uq_active_trip_short_code` automatically.

---

## 3. API Deployment (Render Free — `dekhorasta`)

The repository root includes [`render.yaml`](../render.yaml) configured for the live `dekhorasta` web service.

### Service Configuration

| Setting | Value |
| :--- | :--- |
| Service Name | `dekhorasta` (serves `https://dekhorasta.onrender.com`) |
| Type / Runtime | Web Service / `node` |
| Plan / Region | `free` / `singapore` |
| Root Directory | *(leave blank — repository root so `pnpm-lock.yaml`, `configs/*.yaml`, `database/prisma/`, and `packages/contracts/` stay accessible)* |
| Build Command | `pnpm install --frozen-lockfile --filter @rastalive/api... --filter . && pnpm db:generate && pnpm db:deploy` |
| Start Command | `pnpm --filter @rastalive/api start` |
| Health Check Path | `/health/ready` |

- **Scoped monorepo install:** `--filter @rastalive/api... --filter .` skips `apps/web` and `apps/mobile-sender` during Render builds so installation stays fast and within Render Free memory limits.
- **Port & proxy handling:** `apps/api` listens on `process.env.PORT ?? process.env.API_PORT` (Render injects `PORT`, defaulting to `10000`) and configures `app.set("trust proxy", config.env.trustProxyHops)`. On Render, traffic traverses two hops (**Cloudflare edge -> Render load balancer -> Express**), so set `TRUST_PROXY_HOPS=2` (validated `0..5`; never `trust proxy: true`) so per-IP rate limits (`create_trip_per_ip_per_minute`, `create_trip_per_ip_per_hour`, preview/join limits) isolate real client IPs instead of bucketing everyone under Cloudflare's edge IP.
- **Health endpoints:** `/health/ready` checks live PostgreSQL + PostGIS connectivity (returning `200` when ready or `503` if degraded, without leaking SQL errors or URLs). `/health/live` is a fast process-only liveness check.
- **Boot presence reset:** On startup before binding the HTTP port, `apps/api` runs `resetPresence()` so stale `is_online` flags from an interrupted container are cleared cleanly until sockets reconnect.

### Required Render Environment Variables

Enter all secrets directly in the Render Dashboard (marked `sync: false` in `render.yaml`; never commit real values):

| Variable | Required | Value / Format |
| :--- | :--- | :--- |
| `NODE_ENV` | Yes | `production` |
| `NODE_VERSION` | Yes | `24` |
| `TRUST_PROXY_HOPS` | Yes | `2` (Render's 2-hop Cloudflare edge + LB chain; validated `0..5`, defaults to `1` locally) |
| `DATABASE_URL` | Yes | Supabase Session pooler URI (port `5432`, no `?schema=public`) |
| `SESSION_JWT_SECRET` | Yes | 32+ byte random hex secret (`node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`) |
| `INVITE_HMAC_SECRET` | Yes | Separate 32+ byte random hex secret (never reuse `SESSION_JWT_SECRET`) |
| `CORS_ORIGIN` | Yes | `https://dekhorasta.vercel.app` (exact web origin, no trailing slash) |
| `PUBLIC_WEB_URL` | Yes | `https://dekhorasta.vercel.app` (origin used to build `/join#t=...` invite links) |
| `TRIP_CREATION_DISABLED` | Optional | Set `true` only as an emergency circuit breaker to pause new trip creation |

### Render Free Sleep & Cold-Start Behavior (ADR-028)

- Render Free spins down after ~15 minutes with no inbound traffic; the next request takes ~50–60 seconds to cold-start the Node process.
- Automated expired-room sweeping (`roomSweeper.ts`) pauses while the instance sleeps and resumes automatically on wake. **Kill Room** still erases active room data immediately whenever triggered.
- The web client displays a calm `"Server is waking up..."` message when API calls remain pending past ~3 seconds so users do not assume the app is frozen, and `/privacy` discloses this free-tier behavior explicitly.
- Upgrade `plan: free` to an always-on instance before opening to broad public traffic or strict timed-expiry SLAs.

---

## 4. Web Deployment (Vercel Hobby — `dekhorasta.vercel.app`)

### Project Configuration

1. Import the GitHub repository in Vercel.
2. Set **Root Directory** to `apps/web` and keep **Include files outside the root directory** enabled (required so Next.js transpiles `@rastalive/contracts` from `packages/contracts`).
3. **Framework Preset:** Next.js (`>=16.5.3`).
4. **Node.js Version:** `24.x` (matched by `"engines": { "node": "24.x" }` in `apps/web/package.json`).
5. Add the environment variables below, then deploy.

### Required Vercel Environment Variables

`NEXT_PUBLIC_*` values are baked into the client bundle at build time—trigger a fresh deployment whenever you change them. Never put any secret in a `NEXT_PUBLIC_*` variable.

| Variable | Required | Value |
| :--- | :--- | :--- |
| `ENABLE_EXPERIMENTAL_COREPACK` | Yes | `1` (activates the pinned `pnpm@10.34.10` from root `packageManager`) |
| `NEXT_PUBLIC_API_URL` | Yes | `https://dekhorasta.onrender.com` (no trailing slash) |
| `NEXT_PUBLIC_SOCKET_URL` | Yes | `https://dekhorasta.onrender.com` (no trailing slash) |
| `NEXT_PUBLIC_APP_URL` | Yes | `https://dekhorasta.vercel.app` |
| `NEXT_PUBLIC_MAP_STYLE_URL` | Optional | `https://tiles.openfreemap.org/styles/liberty` (default if omitted) |

### CORS & Origin Alignment

- `CORS_ORIGIN` and `PUBLIC_WEB_URL` on Render **must** match the exact production Vercel origin (`https://dekhorasta.vercel.app`, with no trailing slash).
- Vercel preview deployment URLs (`*.vercel.app`) are intentionally rejected by CORS. Do not loosen `CORS_ORIGIN` to a wildcard; verify API-integrated flows locally or on the production origin.

---

## 5. Optional & Deferred Phase 2 Configuration

- **`SAFE_TRIP` feature flag:** `SAFE_TRIP` remains **disabled** in `configs/trip_policy.yaml` (`enabled_modes: ["CONVOY", "GUIDE_ME"]`), so production rejects `SAFE_TRIP` room creation with `403 MODE_NOT_AVAILABLE` until Phase 2 native mobile field testing (`apps/mobile-sender`, T2.6) is completed and logged.
- **Web Push (`VAPID_*`) — optional until `SAFE_TRIP` launch:**
  - On **Render (`apps/api`)**, optionally configure `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (`mailto:` or `https://` URI).
  - On **Vercel (`apps/web`)**, optionally configure `NEXT_PUBLIC_VAPID_PUBLIC_KEY` with the matching **public** key only (never the private key).
  - When VAPID variables are unset, `apps/api` degrades gracefully: Web Push delivery logs a safe skip event and never crashes or blocks room operations.

---

## 6. Post-Deploy Verification & Smoke Test

Mobile browsers require **HTTPS** for `navigator.geolocation`, so always verify live geolocation against the deployed HTTPS URLs.

1. **API readiness, security headers, and CORS check:**
   ```bash
   curl -i -H "Origin: https://dekhorasta.vercel.app" https://dekhorasta.onrender.com/health/ready
   ```
   Confirm `200 OK`, `{"status":"ready","database":"ok","postgis":"ok"}`, `helmet` security headers, and `access-control-allow-origin: https://dekhorasta.vercel.app`. (If Render was asleep, allow up to ~60s on the first request.)
2. **Web routes check:** Open `https://dekhorasta.vercel.app` and `https://dekhorasta.vercel.app/privacy` and verify clean rendering with zero console errors.
3. **Optional synthetic end-to-end check (auto-cleans via Kill Room):**
   ```bash
   node scripts/fake_drivers.mjs --url https://dekhorasta.onrender.com --drivers 3 --duration 15 --allow-prod
   ```
   Confirm 3 drivers connect, exchange live updates, and leave zero residual rows after the automatic `Kill Room` teardown.

---

## 7. Local Development & Troubleshooting

- **Local env split:** Root `.env` serves `apps/api` and Prisma CLI (`pnpm db:generate`, `pnpm db:deploy`, integration tests). Next.js does not read root `.env`, so copy the `NEXT_PUBLIC_*` lines into `apps/web/.env.local`.
- **Web loads, but API/Socket.IO calls fail:** Check that `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_SOCKET_URL` point to `https://dekhorasta.onrender.com`, `CORS_ORIGIN` on Render is exactly `https://dekhorasta.vercel.app` (no trailing slash), and redeploy Vercel after any `NEXT_PUBLIC_*` edit.
- **Invite links point to `http://localhost:3000`:** Set `PUBLIC_WEB_URL=https://dekhorasta.vercel.app` on Render and redeploy.
- **Migrations hang or fail on Supabase:** Confirm `DATABASE_URL` uses the **Session pooler** on port `5432` (not the Transaction pooler on port `6543`) and has no `?schema=public` query parameter.
- **First request takes ~50–60 seconds:** Expected Render Free cold start (ADR-028); wait for the instance to wake instead of double-submitting.
- **Local Docker drift:** If using local `docker-compose.yml` instead of Supabase, run `docker compose down -v` to recreate a clean local PostGIS instance. Never run destructive resets against Supabase.

---

## 8. Minimum Operations & Recovery

- **Structured redacted logging:** `apps/api` emits JSON logs via `pino` with redaction on authorization headers, tokens, push keys, and coordinates (raw `lat`/`lng` are never logged).
- **Emergency creation pause:** Set `TRIP_CREATION_DISABLED=true` on Render to block new room creation while letting existing rooms finish or be killed cleanly.
- **Safe restarts & rollbacks:** Restarting `dekhorasta` on Render clears stale presence via `resetPresence()`, while active web clients automatically reconnect and hydrate authoritative state via `trip:resync`.
