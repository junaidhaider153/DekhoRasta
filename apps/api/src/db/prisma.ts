import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { PrismaClient } from "../generated/prisma/client";

export interface DatabaseBundle {
  pool: Pool;
  prisma: PrismaClient;
}

export interface DatabaseReadinessResult {
  ready: boolean;
  postgis: boolean;
}

let sharedBundle: DatabaseBundle | null = null;

function resolveDatabaseUrl(explicitUrl?: string): string {
  const url = (explicitUrl ?? process.env.DATABASE_URL ?? "").trim();
  if (!url) {
    throw new Error("DATABASE_URL is not configured.");
  }
  return url;
}

export function createDatabaseBundle(explicitUrl?: string): DatabaseBundle {
  const connectionString = resolveDatabaseUrl(explicitUrl);
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });
  return { pool, prisma };
}

export function getDatabaseBundle(): DatabaseBundle {
  if (!sharedBundle) {
    sharedBundle = createDatabaseBundle();
  }
  return sharedBundle;
}

export function getPrismaClient(): PrismaClient {
  return getDatabaseBundle().prisma;
}

export function getPgPool(): Pool {
  return getDatabaseBundle().pool;
}

/**
 * Verifies live PostgreSQL + PostGIS connectivity without ever throwing or leaking
 * connection strings or raw SQL error details to callers.
 */
export async function checkDatabaseReadiness(): Promise<DatabaseReadinessResult> {
  if (!(process.env.DATABASE_URL ?? "").trim()) {
    return { ready: false, postgis: false };
  }

  try {
    const prisma = getPrismaClient();
    const rows = await prisma.$queryRaw<Array<{ ok: number; postgis_version: string | null }>>`
      SELECT 1 AS ok, PostGIS_Version() AS postgis_version
    `;
    const first = rows[0];
    const hasPostgis =
      first?.ok === 1 &&
      typeof first.postgis_version === "string" &&
      first.postgis_version.length > 0;
    return { ready: hasPostgis, postgis: hasPostgis };
  } catch {
    return { ready: false, postgis: false };
  }
}

export async function closeDatabaseClient(): Promise<void> {
  const bundle = sharedBundle;
  sharedBundle = null;
  if (!bundle) return;

  try {
    await bundle.prisma.$disconnect();
  } finally {
    await bundle.pool.end();
  }
}
