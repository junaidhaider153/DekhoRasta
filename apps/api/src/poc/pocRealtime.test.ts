import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  ClientToServerEvents,
  LocationClearedEventSchema,
  ServerToClientEvents,
  TripErrorPayloadSchema,
  TripLocationEventSchema,
  TripStateEventSchema,
} from "@rastalive/contracts";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app";
import {
  POC_ROOM_ID,
  attachPocRealtime,
  isValidPocKey,
  type PocRealtimeHandle,
} from "./pocRealtime";

const TEST_POC_KEY = "test-poc-secret-key-9f8e7d6c5b4a";

interface TestRig {
  server: http.Server;
  poc: PocRealtimeHandle;
  baseUrl: string;
  clients: ClientSocket[];
  connectClient: (auth: Record<string, unknown>) => Promise<ClientSocket>;
}

const activeRigs: TestRig[] = [];

async function startRig(overrides?: {
  pocKey?: string | undefined;
  maxParticipants?: number;
  rateLimitMaxPer10s?: number;
}): Promise<TestRig> {
  const app = createApp({ corsOrigin: "http://localhost:3000" });
  const server = http.createServer(app);
  const poc = attachPocRealtime(server, {
    corsOrigin: "http://localhost:3000",
    pocKey: overrides && "pocKey" in overrides ? overrides.pocKey : TEST_POC_KEY,
    maxParticipants: overrides?.maxParticipants,
    rateLimitMaxPer10s: overrides?.rateLimitMaxPer10s,
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const clients: ClientSocket[] = [];

  const connectClient = (auth: Record<string, unknown>): Promise<ClientSocket> =>
    new Promise((resolve, reject) => {
      const client = createClient(baseUrl, {
        transports: ["websocket"],
        reconnection: false,
        auth,
      });
      clients.push(client);
      client.once("connect", () => resolve(client));
      client.once("connect_error", (err) => reject(err));
    });

  const rig: TestRig = { server, poc, baseUrl, clients, connectClient };
  activeRigs.push(rig);
  return rig;
}

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 2000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`Timed out waiting for event "${event}"`));
    }, timeoutMs);
    const onEvent = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, onEvent);
  });
}

function expectNoEvent(socket: ClientSocket, event: string, windowMs = 200): Promise<void> {
  return new Promise((resolve, reject) => {
    const onEvent = () => {
      clearTimeout(timer);
      reject(new Error(`Unexpectedly received event "${event}"`));
    };
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      resolve();
    }, windowMs);
    socket.once(event, onEvent);
  });
}

afterEach(async () => {
  while (activeRigs.length > 0) {
    const rig = activeRigs.pop();
    if (!rig) continue;
    for (const c of rig.clients) {
      c.disconnect();
    }
    await rig.poc.close();
    if (rig.server.listening) {
      await new Promise<void>((resolve) => {
        rig.server.close(() => resolve());
      });
    }
  }
});

describe("isValidPocKey (timing-safe helper)", () => {
  it("rejects missing, empty, whitespace, mismatched-length, and wrong keys without throwing", () => {
    expect(isValidPocKey("anything", undefined)).toBe(false);
    expect(isValidPocKey("anything", "")).toBe(false);
    expect(isValidPocKey("   ", "   ")).toBe(false);
    expect(isValidPocKey(undefined, TEST_POC_KEY)).toBe(false);
    expect(isValidPocKey("", TEST_POC_KEY)).toBe(false);
    expect(isValidPocKey(12345, TEST_POC_KEY)).toBe(false);
    expect(isValidPocKey("short", TEST_POC_KEY)).toBe(false);
    expect(isValidPocKey(`${TEST_POC_KEY}-extra`, TEST_POC_KEY)).toBe(false);
    expect(isValidPocKey("x".repeat(TEST_POC_KEY.length), TEST_POC_KEY)).toBe(false);
    expect(isValidPocKey(TEST_POC_KEY, TEST_POC_KEY)).toBe(true);
  });
});

describe("PoC Socket.IO realtime channel (T0.2)", () => {
  it("enforces socket hardening defaults (10KB buffer limit, no connectionStateRecovery)", async () => {
    const rig = await startRig();
    expect(rig.poc.io.engine.opts.maxHttpBufferSize).toBe(10_000);
    const client = await rig.connectClient({ pocKey: TEST_POC_KEY });
    expect(client.recovered).toBeFalsy();
  });

  it("rejects connections when server POC_KEY is missing or empty", async () => {
    const rig = await startRig({ pocKey: "" });
    await expect(rig.connectClient({ pocKey: TEST_POC_KEY })).rejects.toThrow("UNAUTHORIZED");
  });

  it("rejects wrong or mismatched-length POC_KEY and accepts valid POC_KEY with trip:state", async () => {
    const rig = await startRig();
    await expect(rig.connectClient({ pocKey: "bad" })).rejects.toThrow("UNAUTHORIZED");
    await expect(
      rig.connectClient({ pocKey: "x".repeat(TEST_POC_KEY.length) })
    ).rejects.toThrow("UNAUTHORIZED");

    const client = createClient(rig.baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: { pocKey: TEST_POC_KEY, displayName: "Car A" },
    });
    rig.clients.push(client);

    const statePromise = waitForEvent<unknown>(client, ServerToClientEvents.TRIP_STATE);
    const rawState = await statePromise;
    const parsed = TripStateEventSchema.safeParse(rawState);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.roomId).toBe(POC_ROOM_ID);
      expect(parsed.data.snapshot.participants).toHaveLength(1);
      expect(parsed.data.snapshot.participants[0]?.displayName).toBe("Car A");
    }
  });

  it("enforces defensive in-memory participant cap and frees slot on disconnect", async () => {
    const rig = await startRig({ maxParticipants: 2 });
    const c1 = await rig.connectClient({ pocKey: TEST_POC_KEY, displayName: "One" });
    const c2 = await rig.connectClient({ pocKey: TEST_POC_KEY, displayName: "Two" });
    expect(rig.poc.getActiveParticipantCount()).toBe(2);

    await expect(
      rig.connectClient({ pocKey: TEST_POC_KEY, displayName: "Three" })
    ).rejects.toThrow("ROOM_CAPACITY_REACHED");
    expect(rig.poc.getActiveParticipantCount()).toBe(2);

    const clearedPromise = waitForEvent<unknown>(c2, ServerToClientEvents.LOCATION_CLEARED);
    c1.disconnect();
    await clearedPromise;
    expect(rig.poc.getActiveParticipantCount()).toBe(1);

    const c3 = await rig.connectClient({ pocKey: TEST_POC_KEY, displayName: "Three" });
    expect(c3.connected).toBe(true);
    expect(rig.poc.getActiveParticipantCount()).toBe(2);
  });

  it("validates location:update, broadcasts trip:location to peers, and rejects invalid payloads", async () => {
    const rig = await startRig();
    const sender = await rig.connectClient({ pocKey: TEST_POC_KEY, displayName: "Sender" });
    const peer = await rig.connectClient({ pocKey: TEST_POC_KEY, displayName: "Peer" });

    // Invalid payload -> trip:error, no broadcast, nothing stored.
    const invalidErrPromise = waitForEvent<unknown>(sender, ServerToClientEvents.ERROR);
    const noBroadcast = expectNoEvent(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, { lat: 999, lng: 74.3 });
    const errParsed = TripErrorPayloadSchema.safeParse(await invalidErrPromise);
    expect(errParsed.success).toBe(true);
    if (errParsed.success) {
      expect(errParsed.data.code).toBe("VALIDATION_ERROR");
    }
    await noBroadcast;
    expect(rig.poc.getStoredLocationCount()).toBe(0);

    // Valid payload -> broadcast to peer (not echoed to sender).
    const capturedAt = new Date().toISOString();
    const peerLocPromise = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    const noEcho = expectNoEvent(sender, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.5204,
      lng: 74.3587,
      accuracyM: 12,
      speedMps: 14.5,
      headingDeg: 90,
      batteryPct: 84,
      capturedAt,
      sequence: 1,
    });

    const locParsed = TripLocationEventSchema.safeParse(await peerLocPromise);
    expect(locParsed.success).toBe(true);
    if (locParsed.success) {
      expect(locParsed.data.location.lat).toBe(31.5204);
      expect(locParsed.data.location.lng).toBe(74.3587);
      expect(locParsed.data.location.capturedAt).toBe(capturedAt);
      expect(locParsed.data.location.sequence).toBe(1);
    }
    await noEcho;
    expect(rig.poc.getStoredLocationCount()).toBe(1);
  });

  it("rejects pre-fix heartbeatOnly and preserves capturedAt/coords on subsequent heartbeats & >80m fixes", async () => {
    const rig = await startRig({ rateLimitMaxPer10s: 20 });
    const sender = await rig.connectClient({ pocKey: TEST_POC_KEY });
    const peer = await rig.connectClient({ pocKey: TEST_POC_KEY });

    // 1. heartbeatOnly before any stored valid fix -> rejected, nothing stored, no broadcast.
    const preFixErr = waitForEvent<unknown>(sender, ServerToClientEvents.ERROR);
    const noBroadcast = expectNoEvent(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 0,
      lng: 0,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
      heartbeatOnly: true,
    });
    const parsedErr = TripErrorPayloadSchema.parse(await preFixErr);
    expect(parsedErr.code).toBe("VALIDATION_ERROR");
    await noBroadcast;
    expect(rig.poc.getStoredLocationCount()).toBe(0);

    // 2. Store a valid initial fix.
    const initialCapturedAt = new Date(Date.now() - 5000).toISOString();
    const firstLocPromise = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.45,
      lng: 73.13,
      accuracyM: 20,
      capturedAt: initialCapturedAt,
      sequence: 2,
    });
    const firstLoc = TripLocationEventSchema.parse(await firstLocPromise);
    expect(firstLoc.location.lat).toBe(31.45);
    expect(firstLoc.location.capturedAt).toBe(initialCapturedAt);

    // 3. Subsequent heartbeatOnly -> keeps prior coordinates AND capturedAt, refreshes receivedAt.
    const hbLocPromise = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 9.99,
      lng: 9.99,
      accuracyM: 15,
      capturedAt: new Date().toISOString(),
      sequence: 3,
      heartbeatOnly: true,
    });
    const hbLoc = TripLocationEventSchema.parse(await hbLocPromise);
    expect(hbLoc.location.lat).toBe(31.45);
    expect(hbLoc.location.lng).toBe(73.13);
    expect(hbLoc.location.capturedAt).toBe(initialCapturedAt);
    expect(hbLoc.location.sequence).toBe(3);

    // 4. Subsequent >80m accuracy fix -> holds prior coordinates AND capturedAt.
    const badAccPromise = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 32.99,
      lng: 75.99,
      accuracyM: 150,
      capturedAt: new Date().toISOString(),
      sequence: 4,
    });
    const badAccLoc = TripLocationEventSchema.parse(await badAccPromise);
    expect(badAccLoc.location.lat).toBe(31.45);
    expect(badAccLoc.location.lng).toBe(73.13);
    expect(badAccLoc.location.capturedAt).toBe(initialCapturedAt);
    expect(badAccLoc.location.sequence).toBe(4);
  });

  it("drops out-of-order/duplicate sequences and future clock-skew timestamps", async () => {
    const rig = await startRig({ rateLimitMaxPer10s: 20 });
    const sender = await rig.connectClient({ pocKey: TEST_POC_KEY });
    const peer = await rig.connectClient({ pocKey: TEST_POC_KEY });

    const firstLoc = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.5,
      lng: 74.3,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 10,
    });
    await firstLoc;

    // Older sequence (9) must be rejected and not broadcast.
    const staleErr = waitForEvent<unknown>(sender, ServerToClientEvents.ERROR);
    const noStaleBroadcast = expectNoEvent(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 30.0,
      lng: 70.0,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 9,
    });
    expect(TripErrorPayloadSchema.parse(await staleErr).code).toBe("VALIDATION_ERROR");
    await noStaleBroadcast;

    // Duplicate sequence (10) must also be rejected.
    const dupErr = waitForEvent<unknown>(sender, ServerToClientEvents.ERROR);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 30.1,
      lng: 70.1,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 10,
    });
    expect(TripErrorPayloadSchema.parse(await dupErr).code).toBe("VALIDATION_ERROR");

    // Future capturedAt (> 30s skew) must be rejected.
    const skewErr = waitForEvent<unknown>(sender, ServerToClientEvents.ERROR);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.51,
      lng: 74.31,
      accuracyM: 10,
      capturedAt: new Date(Date.now() + 60_000).toISOString(),
      sequence: 11,
    });
    expect(TripErrorPayloadSchema.parse(await skewErr).code).toBe("VALIDATION_ERROR");
  });

  it("clears stored location and broadcasts trip:location-cleared on location:stop and disconnect", async () => {
    const rig = await startRig();
    const sender = await rig.connectClient({ pocKey: TEST_POC_KEY, displayName: "Car 1" });
    const peer = await rig.connectClient({ pocKey: TEST_POC_KEY, displayName: "Car 2" });

    // Send fix #1 so sender is in liveLocations.
    const locPromise = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.52,
      lng: 74.35,
      accuracyM: 15,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    const sentLoc = TripLocationEventSchema.parse(await locPromise);
    const senderParticipantId = sentLoc.location.participantId;
    expect(rig.poc.getStoredLocationCount()).toBe(1);

    // location:stop removes location and broadcasts trip:location-cleared.
    const stopClearedPromise = waitForEvent<unknown>(peer, ServerToClientEvents.LOCATION_CLEARED);
    sender.emit(ClientToServerEvents.LOCATION_STOP);
    const stopCleared = LocationClearedEventSchema.parse(await stopClearedPromise);
    expect(stopCleared.participantId).toBe(senderParticipantId);
    expect(rig.poc.getStoredLocationCount()).toBe(0);
    expect(rig.poc.getActiveParticipantCount()).toBe(2);

    // Sharing can resume after location:stop, then disconnect removes BOTH participant & location.
    const resumedLocPromise = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.53,
      lng: 74.36,
      accuracyM: 15,
      capturedAt: new Date().toISOString(),
      sequence: 2,
    });
    await resumedLocPromise;
    expect(rig.poc.getStoredLocationCount()).toBe(1);

    const discClearedPromise = waitForEvent<unknown>(peer, ServerToClientEvents.LOCATION_CLEARED);
    sender.disconnect();
    const discCleared = LocationClearedEventSchema.parse(await discClearedPromise);
    expect(discCleared.participantId).toBe(senderParticipantId);
    expect(rig.poc.getStoredLocationCount()).toBe(0);
    expect(rig.poc.getActiveParticipantCount()).toBe(1);
  });

  it("enforces per-participant sliding rate limit on location:update", async () => {
    const rig = await startRig({ rateLimitMaxPer10s: 2 });
    const sender = await rig.connectClient({ pocKey: TEST_POC_KEY });
    const peer = await rig.connectClient({ pocKey: TEST_POC_KEY });

    const first = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.5,
      lng: 74.3,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 1,
    });
    await first;

    const second = waitForEvent<unknown>(peer, ServerToClientEvents.TRIP_LOCATION);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.501,
      lng: 74.301,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 2,
    });
    await second;

    const rateErr = waitForEvent<unknown>(sender, ServerToClientEvents.ERROR);
    sender.emit(ClientToServerEvents.LOCATION_UPDATE, {
      lat: 31.502,
      lng: 74.302,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sequence: 3,
    });
    expect(TripErrorPayloadSchema.parse(await rateErr).code).toBe("RATE_LIMITED");
  });
});
