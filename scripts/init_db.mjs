#!/usr/bin/env node
/**
 * Safe, idempotent initial database setup for RastaLive (Prisma 7 + PostGIS + Security Invariants).
 * - If no Prisma migrations exist yet: creates initial migration, embeds PostGIS + invariants, applies it.
 * - If migrations already exist (e.g. fresh clone): verifies invariants are embedded, applies migrations.
 * - Finally generates the Prisma 7 client.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const ROOT = process.cwd();
const migDir = path.join(ROOT, "database/prisma/migrations");

function run(cmd) {
  console.log(`> ${cmd}`);
  execSync(cmd, { stdio: "inherit", cwd: ROOT });
}

const existingMigrations = fs.existsSync(migDir)
  ? fs.readdirSync(migDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  : [];

if (existingMigrations.length === 0) {
  run("pnpm exec prisma migrate dev --create-only --name init");
  run("node scripts/embed_invariants.mjs");
  run("pnpm exec prisma migrate dev");
} else {
  console.log(`Found existing migrations (${existingMigrations.join(", ")}); ensuring invariants are embedded...`);
  run("node scripts/embed_invariants.mjs");
  run("pnpm exec prisma migrate dev");
}

run("pnpm exec prisma generate");
console.log("RastaLive PostGIS database initialized and Prisma 7 client generated.");
