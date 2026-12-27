import dotenv from "dotenv";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app";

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
const corsOrigin = process.env.CORS_ORIGIN ?? "http://localhost:3000";

const app = createApp({ corsOrigin });
const server = http.createServer(app);

server.listen(port, "0.0.0.0", () => {
  console.log(`RastaLive API listening on http://0.0.0.0:${port}`);
});

function shutdown(signal: string): void {
  console.log(`Received ${signal}; shutting down RastaLive API...`);
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
