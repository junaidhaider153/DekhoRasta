#!/usr/bin/env node
/**
 * Idempotently embeds database/sql/001_postgis_and_invariants.sql into the INITIAL Prisma 7 migration.
 * - Prepends [PRE_SCHEMA] (`CREATE EXTENSION IF NOT EXISTS postgis;`) BEFORE table DDL.
 * - Appends [POST_SCHEMA] (SAFE_TRIP short-code CHECK, partial unique index, GIST index) AFTER table DDL.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const migDir = path.join(ROOT, "database/prisma/migrations");
const sqlFile = path.join(ROOT, "database/sql/001_postgis_and_invariants.sql");

if (!fs.existsSync(migDir)) {
  console.error("No migrations found. Run `pnpm db:create-init` first.");
  process.exit(1);
}
const migrations = fs
  .readdirSync(migDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

if (migrations.length === 0) {
  console.error("No migration folders found. Run `pnpm db:create-init` first.");
  process.exit(1);
}

const firstMig = path.join(migDir, migrations[0], "migration.sql");
let body = fs.readFileSync(firstMig, "utf8");
if (body.includes("chk_safe_trip_no_short_code") && body.includes("CREATE EXTENSION IF NOT EXISTS postgis") && body.includes("ENABLE ROW LEVEL SECURITY")) {
  console.log(`PostGIS & security invariants already embedded in ${migrations[0]}. Nothing to do.`);
  process.exit(0);
}

const invRaw = fs.readFileSync(sqlFile, "utf8");
const [prePart, postPart = ""] = invRaw.split("-- [POST_SCHEMA]");
const preSql = (prePart.split("-- [PRE_SCHEMA]")[1] || "").trim();
const postSql = postPart.trim();

const nextBody =
  `-- ===== RastaLive PostGIS Pre-Schema =====
${preSql}

` +
  body.trim() +
  `

-- ===== RastaLive Security & Spatial Invariants =====
${postSql}
`;

fs.writeFileSync(firstMig, nextBody);
console.log(`Embedded PostGIS extension and DB invariants into ${migrations[0]}/migration.sql`);
