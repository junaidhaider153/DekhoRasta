---
name: bootstrap
description: "Day-0 environment verification for RastaLive: checks Node 24.x (>=24.11), pnpm, Docker PostGIS, .env, Antigravity rules/skills, and consistency checker before any feature code."
---
# /bootstrap — Day-0 Environment Verification

Do NOT write feature code in this skill. Verify readiness only:
1. Read `AGENTS.md`, `.agents/rules/*.md`, `configs/*.yaml`, and `docs/MVP_FAST_TRACK.md`.
2. Verify `node -v` (`>=24.11.0 <27.0.0`, project floor; `.nvmrc` is `24`), `pnpm -v` (`>=10.0.0` via `corepack enable`), and Docker (`docker --version`).
3. Confirm `.env` exists (copied from `.env.example`) with `DATABASE_URL`, `SESSION_JWT_SECRET`, `INVITE_HMAC_SECRET`, `POC_KEY` (until T1.3), and `NEXT_PUBLIC_MAP_STYLE_URL` (do NOT print secret values).
4. Run `node scripts/check_consistency.mjs` and report pass/fail.
5. Verify PostGIS container (`docker compose up -d postgres`) responds to `pg_isready`.
6. Summarize readiness status and confirm the next skill is `/phase-0-geosync-poc` (tickets `T0.0`–`T0.1`).
