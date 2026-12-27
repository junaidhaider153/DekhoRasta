# Architecture Review Report — RastaLive v1.3 → v1.4

**Date:** 2026-12-22 | **Verdict:** ready to start development at T0.0. v1.3 is sound; v1.4 closes deployment and small flow gaps. Earlier reviews are in `history/`.

---

## 1. Problems Found and Fixed

| # | Severity | Problem in v1.3 | Fix |
| :-: | :-: | :--- | :--- |
| 1 | High | API listened on `API_PORT` only; hosts such as Railway assign `PORT`, so health checks can fail | `PORT`, then `API_PORT` |
| 2 | High | The API builds invite links but had no setting for the web app's address | `PUBLIC_WEB_URL` |
| 3 | High | Vercel/Netlify plan was incomplete: no monorepo settings, and no statement on where the Socket.IO API can run | `DEPLOYMENT.md` rewritten; ADR-026 |
| 4 | Medium | `GUIDE_ME` rooms could be created in release 0.1, before pins exist | `enabled_modes: ["CONVOY"]` until T1.11 |
| 5 | Medium | Opening a shared `/trip/[roomId]` address without a session had no defined screen; `404` left stale saved sessions | `CLIENT_SPEC.md` §2 |
| 6 | Medium | How the phone receives `POC_KEY` was undefined | URL fragment on `/poc/map` |
| 7 | Medium | Security headers were required but not assigned to any file or ticket | `next.config.ts`, T0.1 |
| 8 | Low | Estimates did not add up (tickets total about 19 days, not 18.5) | Corrected |

## 2. Kept As Is

Architecture, stack, schema, contracts, privacy model and ticket order.

## 3. What Was Run

- Consistency check, contracts typecheck, `prisma generate`.
- The shipped initial migration applied cleanly with `psql` to PostgreSQL 16 + PostGIS, with Row Level Security on all nine app tables.
- A minimal Next.js 16.5.3 app importing the contracts and MapLibre built successfully.

## 4. Not Verified

- `prisma migrate` end to end (the engine could not be downloaded here), Docker, CI on GitHub.
- No real deployment to Vercel, Netlify or Railway; the settings come from their documentation and need a first real deploy (T0.1).
- Real phones, GPS, battery and load.
