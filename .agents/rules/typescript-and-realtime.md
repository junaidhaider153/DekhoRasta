---
trigger: always_on
description: "Strict TypeScript, Zod 4 contracts, Express 5, Socket.IO, and Prisma 7 rules."
---
# TypeScript, Express 5, Socket.IO & Prisma 7 Rules

1. **Strict TypeScript:** `strict: true`, `noUncheckedIndexedAccess: true`, zero `any` in production code.
2. **Single Contract Source:** Import ALL REST DTOs and Socket.IO event schemas from `@rastalive/contracts` (Zod `^4.6.0`). Do not duplicate payload interfaces across `apps/web` and `apps/api`.
3. **Express 5 Conventions:** Use native async promise error handling; do NOT use Express 4 inline regex route params (`/:id(\d+)` fails in Express 5 — validate params with Zod).
4. **Prisma 7 Discipline:** Pin `prisma ~7.10.1`, `@prisma/client ~7.10.1`, `@prisma/adapter-pg ~7.10.1`. Keep `DATABASE_URL` in `/prisma.config.ts` (NEVER in `schema.prisma`). Use `pnpm db:init` locally and `pnpm db:deploy` in CI/production.
5. **Single MapLibre Instance:** Set the worker URL per `docs/CLIENT_SPEC.md` §5; update markers imperatively in MapLibre GL JS `^6.23.0` with `requestAnimationFrame` glide interpolation; never recreate the map instance per GPS tick.
6. **Imports & runtime:** extensionless relative imports in `@rastalive/contracts`; `apps/api` runs with `tsx` (ADR-020).
