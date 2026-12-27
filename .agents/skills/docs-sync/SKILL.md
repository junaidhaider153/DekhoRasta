---
name: docs-sync
description: "Guardrail: synchronizes configs/*.yaml, database/prisma/schema.prisma, packages/contracts, and docs/, then runs check_consistency.mjs."
---
# /docs-sync — Documentation & Contract Sync

1. Run `node scripts/check_consistency.mjs` to detect drift across `AGENTS.md`, `.agents/`, `configs/`, `database/`, `packages/contracts/`, and `docs/`.
2. Ensure every new REST route or Socket.IO event exists in BOTH `packages/contracts/src/` and `docs/API_DOCUMENTATION.md`.
3. Ensure every DB schema or PostGIS change is reflected in `database/prisma/schema.prisma`, `database/sql/001_postgis_and_invariants.sql`, and `docs/DATABASE_SCHEMA.md`.
4. Update `docs/DECISION_LOG.md` for any architectural change and re-run `node scripts/check_consistency.mjs` until green.
