#!/usr/bin/env node
/**
 * RastaLive Documentation, Antigravity Rules/Skills, Prisma 7/PostGIS & Anti-Stalking Consistency Checker.
 * Run before every commit (`node scripts/check_consistency.mjs` or `pnpm run check:docs`).
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const errors = [];
const warnings = [];

function mustExist(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    errors.push(`Missing required file: ${rel}`);
    return null;
  }
  return full;
}

function read(rel) {
  const full = mustExist(rel);
  return full ? fs.readFileSync(full, "utf8") : "";
}

// 1. Required scaffold & documentation files
const requiredFiles = [
  "AGENTS.md",
  "ANTIGRAVITY_MASTER_PROMPT.md",
  "README.md",
  "SECURITY.md",
  ".env.example",
  ".nvmrc",
  "docker-compose.yml",
  "package.json",
  "prisma.config.ts",
  "tsconfig.base.json",
  "configs/trip_policy.yaml",
  "configs/geospatial.yaml",
  "configs/agent.yaml",
  "database/prisma/schema.prisma",
  "database/sql/001_postgis_and_invariants.sql",
  "packages/contracts/package.json",
  "packages/contracts/tsconfig.json",
  "packages/contracts/src/index.ts",
  "packages/contracts/src/schemas.ts",
  "packages/contracts/src/events.ts",
  "packages/contracts/src/geo.ts",
  "scripts/embed_invariants.mjs",
  "scripts/init_db.mjs",
  "docs/PRD.md",
  "docs/TRD.md",
  "docs/TDD.md",
  "docs/SRS.md",
  "docs/ROADMAP.md",
  "docs/MVP_FAST_TRACK.md",
  "docs/DEVELOPMENT_PLAN.md",
  "docs/AI_AGENT_ARCHITECTURE.md",
  "docs/DATABASE_SCHEMA.md",
  "docs/API_DOCUMENTATION.md",
  "docs/TESTING_STRATEGY.md",
  "docs/ARCHITECTURE.md",
  "docs/DECISION_LOG.md",
  "docs/UI_SPEC.md",
  "docs/RESEARCH_AND_VERIFICATION.md",
  "docs/ANTIGRAVITY_GUIDE.md",
  "docs/CHANGELOG.md",
  "docs/REVIEW_REPORT.md",
  "docs/CLIENT_SPEC.md",
  "docs/DEPLOYMENT.md",
  "docs/PRIVACY_AND_TERMS_DRAFT.md",
  "reports/TEMPLATE_phase0_geosync_poc.md",
  "database/prisma/migrations/20261222000000_init/migration.sql",
];
for (const f of requiredFiles) mustExist(f);

// 2. AGENTS.md must have NO YAML frontmatter and stay under 24 KB
const agentsMd = read("AGENTS.md");
if (agentsMd.startsWith("---")) errors.push("AGENTS.md must NOT contain YAML frontmatter.");
if (Buffer.byteLength(agentsMd, "utf8") > 24 * 1024) errors.push("AGENTS.md exceeds 24 KB limit.");

// 3. Validate flat .agents/rules/*.md (<24 KB + valid trigger)
const rulesDir = path.join(ROOT, ".agents/rules");
if (fs.existsSync(rulesDir)) {
  for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      errors.push(`.agents/rules/${entry.name} is a subfolder — Antigravity requires a flat rules folder.`);
      continue;
    }
    if (!entry.name.endsWith(".md")) continue;
    const txt = fs.readFileSync(path.join(rulesDir, entry.name), "utf8");
    if (Buffer.byteLength(txt, "utf8") > 24 * 1024) errors.push(`.agents/rules/${entry.name} exceeds 24 KB.`);
    if (!txt.startsWith("---\n") || !/trigger:\s*(always_on|manual|model_decision|glob)/.test(txt)) {
      errors.push(`.agents/rules/${entry.name} missing valid frontmatter trigger.`);
    }
  }
}

// 4. Validate .agents/skills/<name>/SKILL.md (name matches folder)
const skillsDir = path.join(ROOT, ".agents/skills");
if (fs.existsSync(skillsDir)) {
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillFile)) {
      errors.push(`Skill folder .agents/skills/${entry.name} missing SKILL.md`);
      continue;
    }
    const txt = fs.readFileSync(skillFile, "utf8");
    const m = txt.match(/^---\s*[\s\S]*?name:\s*([^\n\r]+)/);
    if (!m || m[1].trim().replace(/^["']|["']$/g, "") !== entry.name) {
      errors.push(`Skill .agents/skills/${entry.name}/SKILL.md name must match folder.`);
    }
  }
}

// 5. Verify PostGIS + SAFE_TRIP anti-stalking DB constraints exist
const sql = read("database/sql/001_postgis_and_invariants.sql");
if (!sql.includes("CREATE EXTENSION IF NOT EXISTS postgis")) errors.push("Missing PostGIS extension in database/sql/.");
if (!sql.includes("chk_safe_trip_no_short_code")) errors.push("Missing SAFE_TRIP short-code CHECK constraint.");
if (!sql.includes("uq_active_trip_short_code")) errors.push("Missing partial unique active short-code index.");

// 6. Verify ADR-006: NO location_history model in schema.prisma
const schemaPrisma = read("database/prisma/schema.prisma");
if (/model\s+LocationHistory/i.test(schemaPrisma)) {
  errors.push("PRIVACY VIOLATION (ADR-006): schema.prisma must NOT define a LocationHistory table for ephemeral rooms.");
}

// 7. Prisma 7 rules: no `url` in datasource block; provider = "prisma-client"
const dsBlock = schemaPrisma.match(/datasource\s+db\s*\{[\s\S]*?\}/);
if (dsBlock && /^\s*url\s*=/m.test(dsBlock[0])) {
  errors.push("schema.prisma datasource must NOT contain `url` (Prisma 7 reads it from prisma.config.ts).");
}
if (/provider\s*=\s*"prisma-client-js"/.test(schemaPrisma)) {
  errors.push('schema.prisma generator must use provider = "prisma-client" (Prisma 7).');
}

// 8. docker-compose must use PostGIS image and NOT mount SQL into initdb.d
const compose = read("docker-compose.yml");
const composeUncommented = compose.replace(/^\s*#.*$/gm, "");
if (/docker-entrypoint-initdb\.d/.test(composeUncommented)) {
  errors.push("docker-compose.yml must NOT mount SQL into docker-entrypoint-initdb.d; use `pnpm db:init`.");
}
if (!/postgis\/postgis:16/.test(composeUncommented)) {
  errors.push("docker-compose.yml postgres service must use a PostgreSQL 16 PostGIS image.");
}

// 9. Verify Phase 4 AI Co-Pilot disabled by default in configs/agent.yaml (ADR-014)
const agentCfg = read("configs/agent.yaml");
if (!/enabled:\s*false/.test(agentCfg)) {
  errors.push("configs/agent.yaml must keep post_mvp_copilot_agent.enabled: false through Phases 0-3.");
}

// 10. Verify SAFE_TRIP excluded from short_code_allowed_modes in configs/trip_policy.yaml
const tripCfg = read("configs/trip_policy.yaml").replace(/#.*$/gm, "");
if (/short_code_allowed_modes:.*SAFE_TRIP/.test(tripCfg)) {
  errors.push("SECURITY VIOLATION (ADR-007): SAFE_TRIP must NEVER appear in short_code_allowed_modes.");
}

// 11. Package.json ESM, db:deploy, and Node >=24.11 pin
const pkg = JSON.parse(read("package.json") || "{}");
if (pkg.type !== "module") errors.push('Root package.json must declare `"type": "module"` for Prisma 7 ESM.');
if (!pkg.scripts?.["db:deploy"]) errors.push('Root package.json must define `"db:deploy": "prisma migrate deploy"`.');
if (!String(pkg.engines?.node || "").includes("24.11")) errors.push('Root package.json engines.node must require ">=24.11.0".');

// 12. Once Prisma migrations exist, verify PostGIS & SAFE_TRIP CHECK are embedded
const migRoot = path.join(ROOT, "database/prisma/migrations");
if (fs.existsSync(migRoot)) {
  const migs = fs.readdirSync(migRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  if (migs.length > 0) {
    const first = path.join(migRoot, migs[0], "migration.sql");
    const txt = fs.existsSync(first) ? fs.readFileSync(first, "utf8") : "";
    if (!txt.includes("chk_safe_trip_no_short_code") || !txt.includes("postgis")) {
      errors.push(`Initial migration ${migs[0]} missing PostGIS/security invariants. Run \`pnpm db:embed-invariants\`.`);
    }
  }
}

// 13. Sequential numbered H2 headings check in docs/*.md
const docsDir = path.join(ROOT, "docs");
if (fs.existsSync(docsDir)) {
  for (const entry of fs.readdirSync(docsDir)) {
    if (!entry.endsWith(".md")) continue;
    const txt = fs.readFileSync(path.join(docsDir, entry), "utf8");
    const nums = [...txt.matchAll(/^## (\d+)\./gm)].map((m) => Number(m[1]));
    for (let i = 0; i < nums.length; i++) {
      if (nums[i] !== i + 1) {
        errors.push(`docs/${entry} has non-sequential H2 numbering: found ## ${nums[i]}. (expected ## ${i + 1}.)`);
        break;
      }
    }
  }
}

// 14. Contracts must use extensionless relative imports (Next.js/Turbopack cannot map ".js" to ".ts")
for (const f of ["index.ts", "schemas.ts", "events.ts", "geo.ts"]) {
  if (/from\s+"\.[^"]*\.js"/.test(read(`packages/contracts/src/${f}`))) {
    errors.push(`packages/contracts/src/${f} has a ".js" relative import; it breaks the web build.`);
  }
}

// 15. Row Level Security and guide-pin idempotency must stay in place
if (!/ALTER TABLE live_locations\s+ENABLE ROW LEVEL SECURITY/.test(sql)) {
  errors.push("database/sql/ must enable Row Level Security on live_locations (ADR-019).");
}
if (!schemaPrisma.includes("@@unique([createdById, idempotencyKey])")) {
  errors.push("GuideWaypoint must keep its idempotency unique key.");
}

// 16. The stationary heartbeat must be shorter than the LIVE window, or parked cars look weak
const geoCfg = read("configs/geospatial.yaml");
const beat = Number(geoCfg.match(/stationary_heartbeat_ms:\s*(\d+)/)?.[1]);
const live = Number(geoCfg.match(/live_max_sec:\s*(\d+)/)?.[1]);
if (!(beat < live * 1000)) errors.push("stationary_heartbeat_ms must be below live_max_sec.");

// 17. v1.2 consistency guards: fallback_renderer, RemoveParticipantResponseSchema, EventReceipt index, sequential AGENTS.md §1
if (!/fallback_renderer:\s*"list_view"/.test(geoCfg)) {
  errors.push('configs/geospatial.yaml fallback_renderer must be "list_view" per ADR-004 / CLIENT_SPEC.md.');
}
const schemasTs = read("packages/contracts/src/schemas.ts");
if (!schemasTs.includes("RemoveParticipantResponseSchema")) {
  errors.push("packages/contracts/src/schemas.ts must export RemoveParticipantResponseSchema for removal credential rotation.");
}
if (!read("packages/contracts/src/geo.ts").includes("classifyAccuracy")) {
  errors.push("packages/contracts/src/geo.ts must export classifyAccuracy for 50m/80m/500m accuracy tiers.");
}
if (!schemaPrisma.includes("@@index([participantId])")) {
  errors.push("EventReceipt must declare @@index([participantId]) for index-backed purgeRoom() deletes.");
}
if (read("docs/SRS.md").includes("killRoomService.ts")) {
  errors.push("docs/SRS.md still references renamed killRoomService.ts; use purgeRoom.ts.");
}
const sec1 = agentsMd.split("## 2.")[0] || "";
const sec1Nums = [...sec1.matchAll(/^(\d+)\.\s+\*\*/gm)].map((m) => Number(m[1]));
for (let i = 0; i < sec1Nums.length; i++) {
  if (sec1Nums[i] !== i + 1) {
    errors.push(`AGENTS.md §1 has non-sequential invariant numbering: found ${sec1Nums[i]}. (expected ${i + 1}.)`);
    break;
  }
}

// 18. v1.3 guards: honest position age, no buffered GPS, clean dev database, stop-sharing contract
if (!geoCfg.includes("position_stale_after_sec")) errors.push("configs/geospatial.yaml must define position_stale_after_sec (ADR-021).");
if (!read("docs/CLIENT_SPEC.md").includes("socket.volatile.emit")) errors.push("CLIENT_SPEC.md must require volatile location emits (ADR-022).");
if (!/POSTGRES_DB:\s*rastalive_bootstrap/.test(composeUncommented)) errors.push("docker-compose.yml POSTGRES_DB must stay the bootstrap name.");
const eventsTs = read("packages/contracts/src/events.ts");
for (const ev of ["location:stop", "trip:location-cleared", "roadflare:resolve", "roadflare:resolved"]) {
  if (!eventsTs.includes(`"${ev}"`)) errors.push(`events.ts missing ${ev}.`);
  if (!read("docs/API_DOCUMENTATION.md").includes(`\`${ev}\``)) errors.push(`API_DOCUMENTATION.md missing ${ev}.`);
}

if (warnings.length > 0) {
  console.warn("WARNINGS:");
  for (const w of warnings) console.warn("  -", w);
}

if (errors.length > 0) {
  console.error("CONSISTENCY CHECK FAILED:");
  for (const e of errors) console.error("  -", e);
  process.exit(1);
}

console.log("RastaLive v1.4 consistency check PASSED (all docs, configs, Prisma 7/PostGIS rules, Antigravity skills, and anti-stalking invariants verified).");
