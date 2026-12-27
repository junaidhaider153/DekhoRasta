# Deployment & Operations — RastaLive

**Document Version:** 1.4 | **Date:** 2026-12-22 | Prices and limits change; check them before signing up.

---

## 1. Where Each Part Runs

| Part | Choice | Notes |
| :--- | :--- | :--- |
| Web (`apps/web`) | **Vercel** (Netlify also works, §6) | Vercel Hobby is non-commercial only |
| API + Socket.IO (`apps/api`) | Railway, about $5/month | **One** always-on instance |
| Database | Supabase (PostGIS) or a PostGIS Postgres on Railway | Free Supabase projects pause when idle |
| Tiles | OpenFreeMap | No SLA; style URL is configurable |

**Why the API is not on Vercel or Netlify (ADR-026).** Netlify Functions do not hold WebSocket connections. Vercel Functions do (generally available since October 2026), but a connection closes at the function's time limit (300 s on Hobby), and users of one room can land on different instances. Our API keeps presence, latest positions and rate limits in one process, so Vercel would need Redis and a redesign. Revisit only if a single server stops being enough or affordable.

Put the API and database in the same region, ideally the one closest to Pakistan that both offer (for example Singapore or Mumbai).

---

## 2. Environment Variables

| Variable | Where | Value |
| :--- | :--- | :--- |
| `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_SOCKET_URL` | Vercel | API HTTPS address |
| `NEXT_PUBLIC_APP_URL` | Vercel | Web address |
| `NEXT_PUBLIC_MAP_STYLE_URL` | Vercel | Tile style URL |
| `ENABLE_EXPERIMENTAL_COREPACK` | Vercel | `1` (uses the pinned pnpm) |
| `PUBLIC_WEB_URL` | API | Web address, used to build invite links |
| `CORS_ORIGIN` | API | Exactly the web origin, no trailing slash |
| `DATABASE_URL`, `SESSION_JWT_SECRET`, `INVITE_HMAC_SECRET` | API | Generate secrets as shown in `.env.example` |

`NEXT_PUBLIC_*` values are fixed at build time: redeploy after changing them. Never put a secret in one.

Locally, the root `.env` serves the API and Prisma. Next.js does not read it, so copy the `NEXT_PUBLIC_*` lines to `apps/web/.env.local`.

---

## 3. Web on Vercel

1. Import the Git repository. Set **Root Directory** to `apps/web` and keep "include files outside the root directory" enabled (the app imports `packages/contracts`).
2. Framework: Next.js. Node.js: **24.x** (also set `"engines": {"node": "24.x"}` in `apps/web/package.json`).
3. Add the Vercel variables from §2, then deploy.
4. Choose your final domain before sharing links.

Preview deployments have different addresses, so the API's CORS check rejects them. Test API features locally or on the production address; do not open CORS to all `*.vercel.app`.

---

## 4. API on Railway

- Root: the **repository root** (the API reads `configs/` and `packages/`).
- Build: `pnpm install --frozen-lockfile && pnpm db:generate`
- Release (pre-deploy): `pnpm db:deploy`
- Start: `pnpm --filter @rastalive/api start` (runs `tsx src/server.ts`; `tsx` is a runtime dependency)
- The server must listen on `process.env.PORT ?? process.env.API_PORT` on all interfaces.
- With `--filter`, the working directory is `apps/api`: resolve `configs/` from the file's location (`import.meta.url`), not the working directory.
- Health check: `/health/ready`
- `app.set("trust proxy", 1)`, or every user shares one rate-limit bucket.
- **Before the database exists (T0.1–T0.6):** skip `db:generate` and the release step, use `/health/live`, and set `POC_KEY` from T0.2.

On Supabase: turn the Data API off, and use the direct or **session** pooler connection (port 5432), not the transaction pooler, so migrations work.

---

## 5. Phone Testing

Geolocation needs HTTPS, so `http://192.168.x.x` will not work on phones. The apps are deployed on day 1 (T0.1); tunnels are a fallback.

---

## 6. Netlify Instead of Vercel

The web app can run on Netlify with its Next.js support: package directory `apps/web`, build from the repository root with `pnpm --filter @rastalive/web build`, publish `apps/web/.next`, Node 24, same `NEXT_PUBLIC_*` variables. Check the current monorepo guide, as this has not been tried. The API stays on Railway.

---

## 7. Troubleshooting

- **Web loads but cannot connect:** check `NEXT_PUBLIC_API_URL`, `CORS_ORIGIN` (exact match) and redeploy the web app.
- **Invite links point to localhost:** set `PUBLIC_WEB_URL` on the API.
- **`migrate dev` reports drift locally:** Compose uses a throwaway bootstrap database so Prisma creates a clean `rastalive`. If you used an older compose file, run `docker compose down -v` (deletes local data).
- **No Docker:** point `DATABASE_URL` at a hosted PostGIS dev database, never production.
- **Never accept a Prisma reset prompt** on real data, and reject any migration that drops `uq_active_trip_short_code`.

---

## 8. Minimum Operations

Redacted structured logs (`pino`), an uptime monitor on `/health/ready`, and `TRIP_CREATION_DISABLED=true` as an abuse switch. Restarting the API is safe: clients reconnect and resync.
