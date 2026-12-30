import dotenv from "dotenv";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { io, type Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { loadAppConfig } from "../../config";
import { closeDatabaseClient, getPgPool, getPrismaClient } from "../../db/prisma";
import { attachRealtimeGateway } from "../realtime/realtimeGateway";
import { runRoomSweepOnce } from "./roomSweeper";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(currentDir, "../../../../../.env") });

interface ProbeBody {
  roomId: string;
  participantId: string;
  sessionToken: string;
  shortCode: string;
  snapshot: { viewerCount: number };
}

describe("Gap sweep probes (DR-01 to DR-04)", () => {
  const rooms: string[] = [];
  const cleanups: Array<() => Promise<unknown> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
    if (rooms.length > 0) {
      await getPgPool().query("DELETE FROM trip_rooms WHERE id = ANY($1::uuid[])", [
        rooms.splice(0),
      ]);
    }
  });
  afterAll(async () => {
    await closeDatabaseClient();
  });

  async function start() {
    const config = loadAppConfig();
    const app = createApp({
      corsOrigin: config.env.corsOrigin,
      config,
      // Lift the per-minute limits so only the longer-window guard can answer.
      rateLimits: {
        createTripPerMinute: 1000,
        previewOrJoinPerMinute: 1000,
        shortCodeLookupPerMinute: 1000,
      },
    });
    const server = http.createServer(app);
    const realtime = attachRealtimeGateway(server, { config, getPrisma: getPrismaClient });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cleanups.push(async () => {
      await realtime.close();
      if (server.listening) {
        server.close();
      }
    });
    const post = async (p: string, body: unknown) => {
      const res = await fetch(`${url}/api/v1${p}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as ProbeBody };
    };
    const create = async () => {
      const res = await post("/trips", { mode: "CONVOY", title: "probe", creatorDisplayName: "c" });
      if (res.status === 201) rooms.push(res.body.roomId);
      return res;
    };
    const join = (shortCode: string, requestedRole = "TRAVELER") =>
      post("/trips/join", { shortCode, displayName: "j", requestedRole });
    return { url, create, join };
  }

  it("DR-01: one network cannot keep creating rooms", async () => {
    const api = await start();
    let last = 201;
    for (let i = 0; i < 31; i += 1) last = (await api.create()).status;
    expect(last).toBe(429);
  }, 90_000);

  it("DR-02: a join that never connected is released, a member who connected is kept", async () => {
    const api = await start();
    const room = (await api.create()).body;
    const ghost = (await api.join(room.shortCode)).body;
    const seen = (await api.join(room.shortCode)).body;
    const pool = getPgPool();
    await pool.query(
      "UPDATE trip_participants SET joined_at = now() - interval '30 minutes', last_seen_at = now() - interval '30 minutes', is_online = false WHERE room_id = $1",
      [room.roomId]
    );
    await pool.query(
      "UPDATE trip_participants SET last_seen_at = now() - interval '20 minutes' WHERE id = $1",
      [seen.participantId]
    );
    await runRoomSweepOnce({ getPrisma: getPrismaClient, tombstoneHours: 24 });
    const status = async (id: string) =>
      (
        await pool.query<{ s: string }>(
          "SELECT status::text AS s FROM trip_participants WHERE id = $1",
          [id]
        )
      ).rows[0]?.s;
    expect(await status(ghost.participantId)).toBe("LEFT");
    expect(await status(seen.participantId)).toBe("JOINED");
    expect(await status(room.participantId)).toBe("JOINED"); // creator is never released
  });

  it("DR-03: a viewer who never connected is not counted as watching", async () => {
    const api = await start();
    const room = (await api.create()).body;
    const viewer = (await api.join(room.shortCode, "VIEWER")).body;
    expect(viewer.snapshot.viewerCount).toBe(0);
  });

  it("DR-04: a resync flood is limited", async () => {
    const api = await start();
    const room = (await api.create()).body;
    const socket: Socket = io(api.url, {
      transports: ["websocket"],
      auth: { token: room.sessionToken, roomId: room.roomId },
      extraHeaders: { origin: "http://localhost:3000" },
    });
    cleanups.push(() => {
      socket.disconnect();
    });
    let states = 0;
    let limited = 0;
    socket.on("trip:state", () => {
      states += 1;
    });
    socket.on("trip:error", (e: { code: string }) => {
      limited += e.code === "RATE_LIMITED" ? 1 : 0;
    });
    await new Promise<void>((r) => socket.on("connect", () => r()));
    for (let i = 0; i < 100; i += 1) socket.emit("trip:resync", {});
    await new Promise((r) => setTimeout(r, 3000));
    expect(states).toBeLessThanOrEqual(15);
    expect(limited).toBeGreaterThan(0);
  });
});
