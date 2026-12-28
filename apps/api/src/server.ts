import dotenv from "dotenv";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";
import { loadAppConfig } from "./config";
import { closeDatabaseClient, getPrismaClient } from "./db/prisma";
import { attachRealtimeGateway } from "./modules/realtime/realtimeGateway";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../.env") });

// Fail-fast env + YAML policy validation on startup.
const config = loadAppConfig();
const { port, corsOrigin } = config.env;

const app = createApp({ corsOrigin, config });
const server = http.createServer(app);
const realtime = attachRealtimeGateway(server, {
  config,
  getPrisma: getPrismaClient,
});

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

  void Promise.allSettled([realtime.close(), closeDatabaseClient()]).finally(() => {
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
