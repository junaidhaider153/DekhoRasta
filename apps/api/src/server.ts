import dotenv from "dotenv";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";
import { loadAppConfig } from "./config";
import { closeDatabaseClient, getPrismaClient } from "./db/prisma";
import { logger } from "./lib/logger";
import { startGuardianMonitor } from "./modules/guardian/guardianAnomalyService";
import {
  attachRealtimeGateway,
  type RealtimeGatewayHandle,
} from "./modules/realtime/realtimeGateway";
import { resetPresence, startRoomSweeper } from "./modules/trip-room/roomSweeper";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../.env") });

// Fail-fast env + YAML policy validation on startup.
const config = loadAppConfig();
const { port, corsOrigin } = config.env;

let realtime: RealtimeGatewayHandle | null = null;
const app = createApp({
  corsOrigin,
  config,
  getPurgeNotifier: () => realtime,
});
const server = http.createServer(app);
realtime = attachRealtimeGateway(server, {
  config,
  getPrisma: getPrismaClient,
});
const sweeper = startRoomSweeper({
  getPrisma: getPrismaClient,
  config,
  notifier: realtime,
});
const guardianMonitor = startGuardianMonitor({
  service: realtime.guardianAnomalyService,
});

void resetPresence(getPrismaClient())
  .catch(() => logger.warn({ event: "presence_reset_failed" }, "Could not reset presence flags"))
  .finally(() => {
    server.listen(port, "0.0.0.0", () => {
      logger.info({ event: "server_started", port }, "DekhoRasta API listening");
    });
  });

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ event: "server_shutdown", signal }, "Shutting down DekhoRasta API");
  sweeper.stop();
  guardianMonitor.stop();
  const forceTimer = setTimeout(() => process.exit(0), 5_000);
  forceTimer.unref();

  void Promise.allSettled([realtime?.close() ?? Promise.resolve(), closeDatabaseClient()]).finally(
    () => {
      server.close(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      });
    }
  );
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
