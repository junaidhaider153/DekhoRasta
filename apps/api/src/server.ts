import dotenv from "dotenv";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, normalizeOrigin } from "./app";
import { closeDatabaseClient } from "./db/prisma";
import { attachPocRealtime } from "./poc/pocRealtime";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../.env") });

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port value: ${raw}`);
  }
  return parsed;
}

const port = parsePort(process.env.PORT ?? process.env.API_PORT, 4000);
const corsOrigin = normalizeOrigin(process.env.CORS_ORIGIN ?? "http://localhost:3000");
const pocKey = process.env.POC_KEY;

if (!pocKey || pocKey.trim().length === 0) {
  console.warn("POC_KEY is not configured; PoC socket connections will be rejected.");
}

const app = createApp({ corsOrigin });
const server = http.createServer(app);
// Phase 0 only: remove with apps/api/src/poc/ in T1.3.
const pocRealtime = attachPocRealtime(server, { corsOrigin, pocKey });

server.listen(port, "0.0.0.0", () => {
  console.log(`RastaLive API listening on http://0.0.0.0:${port}`);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down RastaLive API...`);
  const forceTimer = setTimeout(() => process.exit(0), 5_000);
  forceTimer.unref();

  void Promise.allSettled([pocRealtime.close(), closeDatabaseClient()]).finally(() => {
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
