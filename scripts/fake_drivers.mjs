#!/usr/bin/env node
/**
 * RastaLive Phase 0 / Load-Test Fake-Driver Simulator (`scripts/fake_drivers.mjs`).
 *
 * Usage:
 *   node scripts/fake_drivers.mjs --drivers 3 --route scripts/routes/sample.json --interval 3000
 *
 * Flags:
 *   --drivers <n>     Number of simulated vehicles (default: 3)
 *   --route <path>    JSON file with { waypoints: [{ lat, lng }, ...] } (default: scripts/routes/sample.json)
 *   --interval <ms>   Emit interval in milliseconds (default: 3000, min: 500)
 *   --url <url>       Target Socket.IO API URL (default: http://localhost:4000)
 *   --poc-key <key>   PoC key (falls back to process.env.POC_KEY or root .env POC_KEY; never printed)
 *   --freeze-gps      Send initial fix then heartbeatOnly: true holding capturedAt & coords
 *   --drop <sec>      After 3 ticks, disconnect for <sec> seconds then reconnect with fresh fix (no replay)
 *   --duration <sec>  Optional auto-stop duration in seconds
 *   --allow-prod      Required to connect to any non-localhost URL
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { io } from "socket.io-client";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
dotenv.config({ path: path.join(REPO_ROOT, ".env") });

function parseArgs(argv) {
  const opts = {
    drivers: 3,
    route: "scripts/routes/sample.json",
    interval: 3000,
    url: "http://localhost:4000",
    pocKey: process.env.POC_KEY ?? "",
    freezeGps: false,
    dropSec: 0,
    durationSec: 0,
    allowProd: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--drivers") {
      opts.drivers = Number.parseInt(argv[++i] ?? "", 10);
    } else if (arg === "--route") {
      opts.route = argv[++i] ?? opts.route;
    } else if (arg === "--interval") {
      opts.interval = Number.parseInt(argv[++i] ?? "", 10);
    } else if (arg === "--url") {
      opts.url = argv[++i] ?? opts.url;
    } else if (arg === "--poc-key") {
      opts.pocKey = argv[++i] ?? "";
    } else if (arg === "--freeze-gps") {
      opts.freezeGps = true;
    } else if (arg === "--drop") {
      opts.dropSec = Number.parseFloat(argv[++i] ?? "0");
    } else if (arg === "--duration") {
      opts.durationSec = Number.parseFloat(argv[++i] ?? "0");
    } else if (arg === "--allow-prod") {
      opts.allowProd = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/fake_drivers.mjs [--drivers 3] [--route scripts/routes/sample.json] [--interval 3000] [--url http://localhost:4000] [--poc-key <key>] [--freeze-gps] [--drop <sec>] [--duration <sec>] [--allow-prod]"
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  return opts;
}

function isLocalHostname(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function haversineMeters(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinDLng * sinDLng;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function bearingDeg(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLng = toRad(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function interpolateAlongRoute(waypoints, progressIndex) {
  const count = waypoints.length;
  const wrapped = ((progressIndex % count) + count) % count;
  const idx = Math.floor(wrapped);
  const nextIdx = (idx + 1) % count;
  const frac = wrapped - idx;
  const a = waypoints[idx];
  const b = waypoints[nextIdx];
  return {
    lat: a.lat + (b.lat - a.lat) * frac,
    lng: a.lng + (b.lng - a.lng) * frac,
    headingDeg: bearingDeg(a, b),
  };
}

const opts = parseArgs(process.argv.slice(2));

let parsedUrl;
try {
  parsedUrl = new URL(opts.url);
} catch {
  console.error(`Invalid --url value: ${opts.url}`);
  process.exit(1);
}

if (!isLocalHostname(parsedUrl.hostname) && !opts.allowProd) {
  console.error(
    `Refusing to run fake drivers against non-localhost target "${parsedUrl.origin}". Pass --allow-prod to override.`
  );
  process.exit(1);
}

if (!Number.isInteger(opts.drivers) || opts.drivers < 1 || opts.drivers > 100) {
  console.error("--drivers must be an integer between 1 and 100.");
  process.exit(1);
}

if (!Number.isInteger(opts.interval) || opts.interval < 500) {
  console.error("--interval must be an integer >= 500 ms.");
  process.exit(1);
}

if (!opts.pocKey || opts.pocKey.trim().length === 0) {
  console.error("Missing PoC key. Pass --poc-key <key> or configure POC_KEY in .env.");
  process.exit(1);
}

const routePath = path.isAbsolute(opts.route) ? opts.route : path.resolve(REPO_ROOT, opts.route);
const routeJson = JSON.parse(fs.readFileSync(routePath, "utf8"));
const waypoints = routeJson.waypoints;
if (!Array.isArray(waypoints) || waypoints.length < 2) {
  console.error(`Route file ${routePath} must contain at least 2 waypoints.`);
  process.exit(1);
}

console.log(
  `Starting ${opts.drivers} fake driver(s) -> ${parsedUrl.origin} (interval=${opts.interval}ms, freezeGps=${opts.freezeGps}, dropSec=${opts.dropSec})`
);

const bots = [];

for (let i = 0; i < opts.drivers; i += 1) {
  const displayName = `Bot-${String(i + 1).padStart(2, "0")}`;
  const socket = io(parsedUrl.origin, {
    transports: ["websocket"],
    reconnection: true,
    auth: {
      pocKey: opts.pocKey,
      displayName,
    },
  });

  const bot = {
    index: i,
    displayName,
    socket,
    sequence: 0,
    tickCount: 0,
    routePos: (i * (waypoints.length / opts.drivers)) % waypoints.length,
    prevPoint: null,
    frozenFix: null,
    dropped: false,
    hasDroppedOnce: false,
    intervalHandle: null,
    dropTimer: null,
  };

  socket.on("connect", () => {
    console.log(`[${displayName}] connected`);
  });

  socket.on("connect_error", (err) => {
    console.error(`[${displayName}] connect_error: ${err.message}`);
  });

  socket.on("trip:error", (err) => {
    console.error(`[${displayName}] trip:error: ${err?.code ?? "UNKNOWN"} - ${err?.message ?? ""}`);
  });

  bot.intervalHandle = setInterval(() => {
    if (!socket.connected || bot.dropped) {
      return;
    }

    bot.tickCount += 1;

    // Optional simulated cellular drop: disconnect for dropSec, then reconnect with fresh fix (never replay).
    if (opts.dropSec > 0 && !bot.hasDroppedOnce && bot.tickCount === 3) {
      bot.hasDroppedOnce = true;
      bot.dropped = true;
      console.log(`[${displayName}] simulating ${opts.dropSec}s drop...`);
      socket.disconnect();
      bot.dropTimer = setTimeout(() => {
        bot.dropped = false;
        // Advance route position during outage so reconnect sends a fresh fix, never stale coordinates.
        bot.routePos = (bot.routePos + 0.6) % waypoints.length;
        console.log(`[${displayName}] reconnecting after drop...`);
        socket.connect();
      }, opts.dropSec * 1000);
      return;
    }

    bot.sequence += 1;

    if (opts.freezeGps && bot.frozenFix) {
      // ADR-021: Hold original capturedAt and coords while sending heartbeatOnly: true.
      socket.volatile.emit("location:update", {
        ...bot.frozenFix,
        sequence: bot.sequence,
        heartbeatOnly: true,
      });
      return;
    }

    // Advance ~0.12 route segment per tick so bots glide smoothly along the synthetic loop.
    bot.routePos = (bot.routePos + 0.12) % waypoints.length;
    const current = interpolateAlongRoute(waypoints, bot.routePos);
    const speedMps = bot.prevPoint
      ? Math.min(35, haversineMeters(bot.prevPoint, current) / (opts.interval / 1000))
      : 12.5;

    const payload = {
      lat: Number(current.lat.toFixed(6)),
      lng: Number(current.lng.toFixed(6)),
      accuracyM: 8 + (i % 5) * 2,
      speedMps: Number(speedMps.toFixed(2)),
      headingDeg: Number(current.headingDeg.toFixed(1)),
      batteryPct: Math.max(20, 92 - i * 4),
      capturedAt: new Date().toISOString(),
      sequence: bot.sequence,
    };

    bot.prevPoint = { lat: payload.lat, lng: payload.lng };
    if (opts.freezeGps && !bot.frozenFix) {
      bot.frozenFix = { ...payload };
      console.log(`[${displayName}] initial fix sent; GPS frozen for subsequent heartbeats`);
    }

    // ADR-022: Always volatile so offline fixes are never buffered and replayed.
    socket.volatile.emit("location:update", payload);
  }, opts.interval);

  bots.push(bot);
}

let shuttingDown = false;
function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Stopping fake drivers (${reason})...`);
  for (const bot of bots) {
    if (bot.intervalHandle) clearInterval(bot.intervalHandle);
    if (bot.dropTimer) clearTimeout(bot.dropTimer);
    if (bot.socket.connected) {
      bot.socket.emit("location:stop");
    }
    bot.socket.disconnect();
  }
  setTimeout(() => process.exit(0), 150);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

if (opts.durationSec > 0) {
  setTimeout(() => shutdown(`duration ${opts.durationSec}s reached`), opts.durationSec * 1000);
}
