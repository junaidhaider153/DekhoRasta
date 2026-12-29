#!/usr/bin/env node
/**
 * DekhoRasta Phase 1 / Load-Test Fake-Driver Simulator (`scripts/fake_drivers.mjs`).
 *
 * Authenticates via real Phase 1 REST + Socket.IO JWT flow:
 *   1. Creates an ephemeral CONVOY room (`POST /api/v1/trips`) as Bot-01 (CREATOR).
 *   2. Joins remaining drivers (`POST /api/v1/trips/join`) as TRAVELERs using the invite token.
 *   3. Connects each bot over Socket.IO with verified HS256 participant JWTs and streams
 *      `location:update` via `socket.volatile.emit` along a synthetic route.
 *   4. Measures end-to-end server ingest + broadcast latency (p50/p95/p99), fan-out counts,
 *      errors/drops, and memory footprint.
 *   5. Atomically kills & purges the room (`POST /api/v1/trips/:id/end { action: "KILL" }`)
 *      on exit so zero live_locations rows remain in PostgreSQL.
 *
 * Usage:
 *   node scripts/fake_drivers.mjs --drivers 15 --route scripts/routes/sample.json --interval 3000 --duration 45
 *
 * Flags:
 *   --drivers <n>          Number of simulated vehicles (default: 3, max: 100)
 *   --route <path>         JSON file with { waypoints: [{ lat, lng }, ...] } (default: scripts/routes/sample.json)
 *   --interval <ms>        Emit interval in milliseconds (default: 3000, min: 500)
 *   --url <url>            Target API / Socket.IO URL (default: http://localhost:4000)
 *   --freeze-gps           Send initial fix then heartbeatOnly: true holding capturedAt & coords
 *   --drop <sec>           After 3 ticks, disconnect for <sec> seconds then reconnect with fresh fix (no replay)
 *   --duration <sec>       Optional auto-stop duration in seconds
 *   --report-json <path>   Optional path to write redacted JSON metrics summary
 *   --allow-prod           Required to connect to any non-localhost URL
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
    freezeGps: false,
    dropSec: 0,
    durationSec: 0,
    reportJson: "",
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
    } else if (arg === "--freeze-gps") {
      opts.freezeGps = true;
    } else if (arg === "--drop") {
      opts.dropSec = Number.parseFloat(argv[++i] ?? "0");
    } else if (arg === "--duration") {
      opts.durationSec = Number.parseFloat(argv[++i] ?? "0");
    } else if (arg === "--report-json") {
      opts.reportJson = argv[++i] ?? "";
    } else if (arg === "--allow-prod") {
      opts.allowProd = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/fake_drivers.mjs [--drivers 15] [--route scripts/routes/sample.json] [--interval 3000] [--url http://localhost:4000] [--freeze-gps] [--drop <sec>] [--duration <sec>] [--report-json <path>] [--allow-prod]"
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
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function haversineMeters(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinDLng * sinDLng;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function bearingDeg(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLng = toRad(b.lng - a.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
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

function extractInviteToken(inviteUrl) {
  const parsed = new URL(inviteUrl);
  const hash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
  const params = new URLSearchParams(hash);
  const token = params.get("t");
  if (!token) {
    throw new Error("Invite URL did not contain a #t= fragment token.");
  }
  return token;
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return Math.round(sortedValues[idx] * 100) / 100;
}

async function apiJson(baseUrl, pathname, options) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = data?.error?.code ?? `HTTP_${res.status}`;
    const message = data?.error?.message ?? res.statusText;
    throw new Error(`${pathname} failed (${res.status} ${code}): ${message}`);
  }
  return data;
}

async function main() {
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

  const routePath = path.isAbsolute(opts.route)
    ? opts.route
    : path.resolve(REPO_ROOT, opts.route);
  const routeJson = JSON.parse(fs.readFileSync(routePath, "utf8"));
  const waypoints = routeJson.waypoints;
  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    console.error(`Route file ${routePath} must contain at least 2 waypoints.`);
    process.exit(1);
  }

  const apiOrigin = parsedUrl.origin;
  console.log(
    `Creating Phase 1 CONVOY room at ${apiOrigin} for ${opts.drivers} bot(s) (interval=${opts.interval}ms, duration=${opts.durationSec || "manual"}s, freezeGps=${opts.freezeGps}, dropSec=${opts.dropSec})`
  );

  // 1. Bot-01 creates CONVOY room via authenticated Phase 1 API.
  const created = await apiJson(apiOrigin, "/api/v1/trips", {
    method: "POST",
    body: JSON.stringify({
      mode: "CONVOY",
      title: `Load Sim (${opts.drivers} bots)`,
      creatorDisplayName: "Bot-01",
      vehicleType: "CAR",
      ttlHours: 1,
    }),
  });

  const roomId = created.roomId;
  const creatorToken = created.sessionToken;
  const inviteToken = extractInviteToken(created.inviteUrl);

  const credentials = [
    {
      index: 0,
      displayName: "Bot-01",
      participantId: created.participantId,
      sessionToken: creatorToken,
    },
  ];

  // 2. Remaining bots join with the real 192-bit invite token.
  for (let i = 1; i < opts.drivers; i += 1) {
    const displayName = `Bot-${String(i + 1).padStart(2, "0")}`;
    const joined = await apiJson(apiOrigin, "/api/v1/trips/join", {
      method: "POST",
      body: JSON.stringify({
        inviteToken,
        displayName,
        requestedRole: "TRAVELER",
        vehicleType: "CAR",
      }),
    });
    credentials.push({
      index: i,
      displayName,
      participantId: joined.participantId,
      sessionToken: joined.sessionToken,
    });
  }

  console.log(`Provisioned room ${roomId} with ${credentials.length} authenticated bots.`);

  const stats = {
    roomId,
    drivers: credentials.length,
    intervalMs: opts.interval,
    startedAt: new Date().toISOString(),
    endedAt: null,
    durationSecMeasured: 0,
    updatesSent: 0,
    updatesAckedByBroadcast: 0,
    totalBroadcastsObserved: 0,
    connectErrors: 0,
    tripErrors: 0,
    disconnects: 0,
    peakRssMb: 0,
    peakHeapUsedMb: 0,
    killedCleanly: false,
  };

  const sentTimestamps = new Map(); // `${participantId}:${sequence}` -> Date.now ms
  const confirmedUpdates = new Set(); // unique `${participantId}:${sequence}` received by at least one peer
  const firstPeerLatenciesMs = [];
  const fanoutLatenciesMs = [];
  const bots = [];
  const startWallMs = Date.now();

  const memTimer = setInterval(() => {
    const mem = process.memoryUsage();
    stats.peakRssMb = Math.max(stats.peakRssMb, Math.round((mem.rss / 1024 / 1024) * 10) / 10);
    stats.peakHeapUsedMb = Math.max(
      stats.peakHeapUsedMb,
      Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10
    );
  }, 1000);
  memTimer.unref();

  for (const cred of credentials) {
    const socket = io(apiOrigin, {
      transports: ["websocket"],
      reconnection: true,
      auth: {
        token: cred.sessionToken,
        roomId,
      },
    });

    const bot = {
      ...cred,
      socket,
      sequence: 0,
      tickCount: 0,
      routePos: (cred.index * (waypoints.length / credentials.length)) % waypoints.length,
      prevPoint: null,
      frozenFix: null,
      dropped: false,
      hasDroppedOnce: false,
      intervalHandle: null,
      dropTimer: null,
    };

    socket.on("connect_error", (err) => {
      stats.connectErrors += 1;
      console.error(`[${bot.displayName}] connect_error: ${err.message}`);
    });

    socket.on("disconnect", () => {
      if (!shuttingDown && !bot.dropped) {
        stats.disconnects += 1;
      }
    });

    socket.on("trip:error", (err) => {
      stats.tripErrors += 1;
      console.error(
        `[${bot.displayName}] trip:error: ${err?.code ?? "UNKNOWN"} - ${err?.message ?? ""}`
      );
    });

    socket.on("trip:location", (event) => {
      const loc = event?.location;
      if (!loc) return;
      stats.totalBroadcastsObserved += 1;
      const key = `${loc.participantId}:${loc.sequence}`;
      const sentAt = sentTimestamps.get(key);
      if (typeof sentAt === "number") {
        const latency = Date.now() - sentAt;
        fanoutLatenciesMs.push(latency);
        if (!confirmedUpdates.has(key)) {
          confirmedUpdates.add(key);
          stats.updatesAckedByBroadcast += 1;
          firstPeerLatenciesMs.push(latency);
        }
      }
    });

    // Stagger start offsets across the interval so all N bots do not spike the same millisecond.
    const staggerMs = Math.floor((cred.index / credentials.length) * Math.min(opts.interval, 1500));

    const sendTick = () => {
      if (!socket.connected || bot.dropped || shuttingDown) {
        return;
      }

      bot.tickCount += 1;

      if (opts.dropSec > 0 && !bot.hasDroppedOnce && bot.tickCount === 3) {
        bot.hasDroppedOnce = true;
        bot.dropped = true;
        socket.disconnect();
        bot.dropTimer = setTimeout(() => {
          bot.dropped = false;
          bot.routePos = (bot.routePos + 0.6) % waypoints.length;
          if (!shuttingDown) socket.connect();
        }, opts.dropSec * 1000);
        return;
      }

      bot.sequence += 1;
      const key = `${bot.participantId}:${bot.sequence}`;
      sentTimestamps.set(key, Date.now());
      if (sentTimestamps.size > 5000) {
        const oldestKey = sentTimestamps.keys().next().value;
        if (oldestKey) sentTimestamps.delete(oldestKey);
      }

      if (opts.freezeGps && bot.frozenFix) {
        stats.updatesSent += 1;
        socket.volatile.emit("location:update", {
          ...bot.frozenFix,
          sequence: bot.sequence,
          heartbeatOnly: true,
        });
        return;
      }

      bot.routePos = (bot.routePos + 0.12) % waypoints.length;
      const current = interpolateAlongRoute(waypoints, bot.routePos);
      const speedMps = bot.prevPoint
        ? Math.min(35, haversineMeters(bot.prevPoint, current) / (opts.interval / 1000))
        : 12.5;

      const payload = {
        lat: Number(current.lat.toFixed(6)),
        lng: Number(current.lng.toFixed(6)),
        accuracyM: 8 + (bot.index % 5) * 2,
        speedMps: Number(speedMps.toFixed(2)),
        headingDeg: Number(current.headingDeg.toFixed(1)),
        batteryPct: Math.max(20, 92 - (bot.index % 15) * 4),
        capturedAt: new Date().toISOString(),
        sequence: bot.sequence,
      };

      bot.prevPoint = { lat: payload.lat, lng: payload.lng };
      if (opts.freezeGps && !bot.frozenFix) {
        bot.frozenFix = { ...payload };
      }

      stats.updatesSent += 1;
      socket.volatile.emit("location:update", payload);
    };

    bot.startTimer = setTimeout(() => {
      sendTick();
      bot.intervalHandle = setInterval(sendTick, opts.interval);
    }, staggerMs);

    bots.push(bot);
  }

  let shuttingDown = false;
  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(memTimer);

    console.log(`Stopping fake drivers (${reason})...`);
    for (const bot of bots) {
      if (bot.startTimer) clearTimeout(bot.startTimer);
      if (bot.intervalHandle) clearInterval(bot.intervalHandle);
      if (bot.dropTimer) clearTimeout(bot.dropTimer);
    }

    // Brief drain so final in-flight broadcasts settle before measuring summary.
    await new Promise((r) => setTimeout(r, 600));

    for (const bot of bots) {
      if (bot.socket.connected) {
        bot.socket.emit("location:stop");
      }
      bot.socket.disconnect();
    }

    // Atomically Kill & purge the load-test room so zero live_locations remain.
    try {
      await apiJson(apiOrigin, `/api/v1/trips/${roomId}/end`, {
        method: "POST",
        headers: { Authorization: `Bearer ${creatorToken}` },
        body: JSON.stringify({ action: "KILL" }),
      });
      stats.killedCleanly = true;
    } catch (err) {
      console.error(`Failed to kill load-test room ${roomId}: ${err.message}`);
    }

    const mem = process.memoryUsage();
    stats.peakRssMb = Math.max(stats.peakRssMb, Math.round((mem.rss / 1024 / 1024) * 10) / 10);
    stats.peakHeapUsedMb = Math.max(
      stats.peakHeapUsedMb,
      Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10
    );
    stats.endedAt = new Date().toISOString();
    stats.durationSecMeasured = Math.round(((Date.now() - startWallMs) / 1000) * 10) / 10;

    const sortedFirstPeer = [...firstPeerLatenciesMs].sort((a, b) => a - b);
    const sortedFanout = [...fanoutLatenciesMs].sort((a, b) => a - b);

    const summary = {
      ...stats,
      ackLatencyMs: {
        samples: sortedFirstPeer.length,
        p50: percentile(sortedFirstPeer, 50),
        p95: percentile(sortedFirstPeer, 95),
        p99: percentile(sortedFirstPeer, 99),
        max: sortedFirstPeer.length
          ? Math.round(sortedFirstPeer[sortedFirstPeer.length - 1] * 100) / 100
          : null,
      },
      fanoutLatencyMs: {
        samples: sortedFanout.length,
        p50: percentile(sortedFanout, 50),
        p95: percentile(sortedFanout, 95),
        p99: percentile(sortedFanout, 99),
        max: sortedFanout.length
          ? Math.round(sortedFanout[sortedFanout.length - 1] * 100) / 100
          : null,
      },
    };

    console.log("LOAD_TEST_SUMMARY_JSON:" + JSON.stringify(summary));

    if (opts.reportJson) {
      const reportOut = path.isAbsolute(opts.reportJson)
        ? opts.reportJson
        : path.resolve(REPO_ROOT, opts.reportJson);
      fs.writeFileSync(reportOut, JSON.stringify(summary, null, 2) + "\n", "utf8");
    }

    process.exit(stats.killedCleanly && stats.connectErrors === 0 ? 0 : 1);
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  if (opts.durationSec > 0) {
    setTimeout(() => void shutdown(`duration ${opts.durationSec}s reached`), opts.durationSec * 1000);
  }
}

main().catch((err) => {
  console.error(`fake_drivers failed: ${err.message}`);
  process.exit(1);
});
