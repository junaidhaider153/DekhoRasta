import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientToServerEvents } from "@rastalive/contracts";
import {
  GeoTracker,
  detectInAppWebview,
  type DocumentVisibilityLike,
  type GeoPositionErrorLike,
  type GeoPositionLike,
  type GeoSocketLike,
  type GeolocationLike,
  type LocationUpdatePayload,
  type StorageLike,
  type WakeLockLike,
  type WakeLockSentinelLike,
} from "./geoTracker";

function createMockGeolocation() {
  let watchCallback: ((pos: GeoPositionLike) => void) | null = null;
  let errorCallback: ((err: GeoPositionErrorLike) => void) | null = null;
  let nextWatchId = 1;

  const watchPosition = vi.fn(
    (
      onSuccess: (pos: GeoPositionLike) => void,
      onError?: (err: GeoPositionErrorLike) => void
    ) => {
      watchCallback = onSuccess;
      errorCallback = onError ?? null;
      return nextWatchId++;
    }
  );
  const getCurrentPosition = vi.fn();
  const clearWatch = vi.fn();

  const geolocation: GeolocationLike = {
    watchPosition,
    getCurrentPosition,
    clearWatch,
  };

  return {
    geolocation,
    watchPosition,
    getCurrentPosition,
    clearWatch,
    triggerFix(pos: GeoPositionLike) {
      watchCallback?.(pos);
    },
    triggerError(err: GeoPositionErrorLike) {
      errorCallback?.(err);
    },
  };
}

function createMockSocket() {
  const volatileEmit = vi.fn<GeoSocketLike["volatile"]["emit"]>();
  const emit = vi.fn<GeoSocketLike["emit"]>();
  const socket: GeoSocketLike = {
    volatile: { emit: volatileEmit },
    emit,
  };
  return { socket, volatileEmit, emit };
}

function createMockStorage() {
  const map = new Map<string, string>();
  const storage: StorageLike = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
  return { storage, map };
}

function createMockDocument() {
  let visibilityState = "visible";
  const listeners = new Set<() => void>();
  const doc: DocumentVisibilityLike = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
  };
  return {
    doc,
    listenerCount: () => listeners.size,
    setVisibility(next: "visible" | "hidden") {
      visibilityState = next;
      for (const listener of listeners) listener();
    },
  };
}

function makePos(overrides: {
  lat: number;
  lng: number;
  accuracy: number;
  speed?: number | null;
  heading?: number | null;
  timestamp: number;
}): GeoPositionLike {
  return {
    coords: {
      latitude: overrides.lat,
      longitude: overrides.lng,
      accuracy: overrides.accuracy,
      speed: overrides.speed === undefined ? null : overrides.speed,
      heading: overrides.heading === undefined ? null : overrides.heading,
    },
    timestamp: overrides.timestamp,
  };
}

describe("detectInAppWebview", () => {
  it("detects common mobile in-app webviews and returns null for standard browsers", () => {
    expect(detectInAppWebview("Mozilla/5.0 ... WhatsApp/2.26.1")).toBe("WhatsApp");
    expect(detectInAppWebview("Mozilla/5.0 ... Instagram 350.0")).toBe("Instagram");
    expect(detectInAppWebview("Mozilla/5.0 ... FBAN/FBIOS;FBAV/450")).toBe("Facebook");
    expect(detectInAppWebview("Mozilla/5.0 ... Line/14.2")).toBe("LINE");
    expect(
      detectInAppWebview(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36"
      )
    ).toBeNull();
  });
});

describe("GeoTracker (T0.4 foreground GPS pipeline)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("never emits pre-fix heartbeats and surfaces Precise Location guidance when fixes stay >500m", () => {
    const geo = createMockGeolocation();
    const { socket, volatileEmit } = createMockSocket();
    const { storage } = createMockStorage();

    const tracker = new GeoTracker({
      socket,
      getServerOffsetMs: () => 0,
      geolocation: geo.geolocation,
      wakeLock: null,
      document: null,
      storage,
      getBatteryPct: async () => null,
    });

    tracker.start();
    expect(geo.watchPosition).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ enableHighAccuracy: true })
    );

    // Advance 15s with no fix -> must emit ZERO pre-fix heartbeats.
    vi.advanceTimersByTime(15_000);
    expect(volatileEmit).not.toHaveBeenCalled();

    // Two consecutive >500m coarse fixes -> rejected, still zero emits, needsPreciseLocation becomes true.
    geo.triggerFix(makePos({ lat: 31.5, lng: 74.3, accuracy: 650, timestamp: Date.now() }));
    expect(volatileEmit).not.toHaveBeenCalled();
    expect(tracker.getStatus().needsPreciseLocation).toBe(false);

    geo.triggerFix(makePos({ lat: 31.5, lng: 74.3, accuracy: 800, timestamp: Date.now() }));
    expect(volatileEmit).not.toHaveBeenCalled();
    expect(tracker.getStatus().needsPreciseLocation).toBe(true);

    // First valid <= 500m fix (250m = APPROXIMATE) -> accepted & emitted immediately, clears precise warning.
    geo.triggerFix(makePos({ lat: 31.51, lng: 74.31, accuracy: 250, timestamp: Date.now() }));
    expect(volatileEmit).toHaveBeenCalledTimes(1);
    expect(tracker.getStatus().hasValidFix).toBe(true);
    expect(tracker.getStatus().accuracyTier).toBe("APPROXIMATE");
    expect(tracker.getStatus().needsPreciseLocation).toBe(false);

    tracker.stop();
  });

  it("enforces adaptive cadence (3s moving, 5s slow, 10s stationary heartbeat) and preserves capturedAt on heartbeats & >80m fixes", () => {
    const geo = createMockGeolocation();
    const { socket, volatileEmit } = createMockSocket();
    const { storage } = createMockStorage();

    const tracker = new GeoTracker({
      socket,
      getServerOffsetMs: () => 5_000, // server is +5s ahead of client clock
      geolocation: geo.geolocation,
      wakeLock: null,
      document: null,
      storage,
      getBatteryPct: async () => 85,
    });

    tracker.start();

    // 1. Initial highway fix (> 4.2 m/s) -> emitted immediately, next interval = 3000ms.
    const t0 = Date.now();
    geo.triggerFix(
      makePos({ lat: 31.48, lng: 74.24, accuracy: 12, speed: 15, heading: 90, timestamp: t0 })
    );
    expect(volatileEmit).toHaveBeenCalledTimes(1);
    const firstPayload = volatileEmit.mock.calls[0]?.[1] as LocationUpdatePayload;
    expect(firstPayload.capturedAt).toBe(new Date(t0 + 5_000).toISOString());
    expect(firstPayload.heartbeatOnly).toBeUndefined();
    expect(firstPayload.sequence).toBe(1);

    // 2. Next fix arrives at slow speed (2.0 m/s) -> buffered until the 3s cadence tick fires.
    vi.advanceTimersByTime(1_500);
    const t1 = Date.now();
    geo.triggerFix(
      makePos({ lat: 31.481, lng: 74.241, accuracy: 20, speed: 2.0, heading: 92, timestamp: t1 })
    );
    expect(volatileEmit).toHaveBeenCalledTimes(1); // Not emitted early!

    vi.advanceTimersByTime(1_500); // t = 3000ms -> 3s tick fires!
    expect(volatileEmit).toHaveBeenCalledTimes(2);
    const secondPayload = volatileEmit.mock.calls[1]?.[1] as LocationUpdatePayload;
    expect(secondPayload.lat).toBe(31.481);
    expect(secondPayload.capturedAt).toBe(new Date(t1 + 5_000).toISOString());
    expect(secondPayload.sequence).toBe(2);

    // 3. Slow cadence is now 5000ms. A >80m degraded/rejected fix arrives during this window.
    vi.advanceTimersByTime(3_000);
    geo.triggerFix(
      makePos({ lat: 32.99, lng: 75.99, accuracy: 140, speed: 20, heading: 180, timestamp: Date.now() })
    );
    expect(volatileEmit).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(2_000); // t = 8000ms (5s after last emit)
    expect(volatileEmit).toHaveBeenCalledTimes(3);
    const rejectedFallback = volatileEmit.mock.calls[2]?.[1] as LocationUpdatePayload;
    // Must hold prior good coords AND original t1 capturedAt, with heartbeatOnly: true!
    expect(rejectedFallback.heartbeatOnly).toBe(true);
    expect(rejectedFallback.lat).toBe(31.481);
    expect(rejectedFallback.lng).toBe(74.241);
    expect(rejectedFallback.capturedAt).toBe(new Date(t1 + 5_000).toISOString());
    expect(rejectedFallback.sequence).toBe(3);

    // 4. Next cadence is 10000ms stationary heartbeat (no watchPosition callback at all).
    vi.advanceTimersByTime(9_999);
    expect(volatileEmit).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1); // 10000ms elapsed
    expect(volatileEmit).toHaveBeenCalledTimes(4);
    const hbPayload = volatileEmit.mock.calls[3]?.[1] as LocationUpdatePayload;
    expect(hbPayload.heartbeatOnly).toBe(true);
    expect(hbPayload.lat).toBe(31.481);
    expect(hbPayload.capturedAt).toBe(new Date(t1 + 5_000).toISOString());
    expect(hbPayload.sequence).toBe(4);

    tracker.stop();
  });

  it("triggers 20s silence refresh via getCurrentPosition({ enableHighAccuracy: true, maximumAge: 0, timeout: 10000 })", () => {
    const geo = createMockGeolocation();
    const { socket } = createMockSocket();
    const { storage } = createMockStorage();

    const tracker = new GeoTracker({
      socket,
      getServerOffsetMs: () => 0,
      geolocation: geo.geolocation,
      wakeLock: null,
      document: null,
      storage,
      getBatteryPct: async () => null,
    });

    tracker.start();
    geo.triggerFix(makePos({ lat: 31.5, lng: 74.3, accuracy: 10, speed: 0, timestamp: Date.now() }));

    vi.advanceTimersByTime(19_999);
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1); // 20_000ms silence
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(geo.getCurrentPosition).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Function),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10_000 }
    );

    tracker.stop();
  });

  it("derives speed from Haversine displacement when coords.speed is null and guards micro-jitter", () => {
    const geo = createMockGeolocation();
    const { socket, volatileEmit } = createMockSocket();
    const { storage } = createMockStorage();

    const tracker = new GeoTracker({
      socket,
      getServerOffsetMs: () => 0,
      geolocation: geo.geolocation,
      wakeLock: null,
      document: null,
      storage,
      getBatteryPct: async () => null,
    });

    tracker.start();

    const t0 = Date.now();
    geo.triggerFix(makePos({ lat: 31.5, lng: 74.3, accuracy: 10, speed: null, timestamp: t0 }));
    expect(volatileEmit).toHaveBeenCalledTimes(1);

    // Move ~111m north over 10s -> ~11.1 m/s derived speed (> 4.2 m/s highway cadence).
    vi.advanceTimersByTime(10_000);
    geo.triggerFix(
      makePos({ lat: 31.501, lng: 74.3, accuracy: 10, speed: null, timestamp: t0 + 10_000 })
    );
    // Cadence timer fired at 10s (stationary heartbeat), wait for next tick or emit before tick:
    // Actually trigger before the 10s tick to verify derived speed!
    tracker.stop();

    // Clean second run with fix arriving at t+5s (before 10s tick)
    volatileEmit.mockClear();
    tracker.start();
    const tStart = Date.now();
    geo.triggerFix(makePos({ lat: 31.5, lng: 74.3, accuracy: 10, speed: null, timestamp: tStart }));
    vi.advanceTimersByTime(5_000);
    // ~111m in 5s = ~22.2 m/s
    geo.triggerFix(
      makePos({ lat: 31.501, lng: 74.3, accuracy: 10, speed: null, timestamp: tStart + 5_000 })
    );
    vi.advanceTimersByTime(5_000); // 10s cadence tick fires and processes pending fix
    const movedPayload = volatileEmit.mock.calls[1]?.[1] as LocationUpdatePayload;
    expect(movedPayload.speedMps).toBeGreaterThan(20);
    expect(movedPayload.speedMps).toBeLessThan(25);

    // Micro-jitter (< 3m) with null speed -> clamped to 0 m/s.
    vi.advanceTimersByTime(1_000);
    geo.triggerFix(
      makePos({
        lat: 31.501005, // ~0.55m shift
        lng: 74.3,
        accuracy: 10,
        speed: null,
        timestamp: tStart + 11_000,
      })
    );
    vi.advanceTimersByTime(2_000); // 3s highway tick fires
    const jitterPayload = volatileEmit.mock.calls[2]?.[1] as LocationUpdatePayload;
    expect(jitterPayload.speedMps).toBe(0);

    tracker.stop();
  });

  it("persists monotonic sequence across stop/restart, handles WakeLock + visibilitychange, and cleans up completely on stop", async () => {
    const geo = createMockGeolocation();
    const { socket, volatileEmit, emit } = createMockSocket();
    const { storage } = createMockStorage();
    const mockDoc = createMockDocument();
    const onVisibilityResume = vi.fn();

    const releaseSpy = vi.fn(async () => {});
    const sentinel: WakeLockSentinelLike = { release: releaseSpy };
    const requestSpy = vi.fn(async () => sentinel);
    const wakeLock: WakeLockLike = { request: requestSpy };

    const tracker = new GeoTracker({
      socket,
      getServerOffsetMs: () => 0,
      onVisibilityResume,
      geolocation: geo.geolocation,
      wakeLock,
      document: mockDoc.doc,
      storage,
      getBatteryPct: async () => null,
    });

    tracker.start();
    await Promise.resolve();
    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(mockDoc.listenerCount()).toBe(1);

    geo.triggerFix(makePos({ lat: 31.5, lng: 74.3, accuracy: 10, speed: 5, timestamp: Date.now() }));
    expect(volatileEmit).toHaveBeenCalledWith(
      ClientToServerEvents.LOCATION_UPDATE,
      expect.objectContaining({ sequence: 1 })
    );

    // Hide then return visible -> re-acquires WakeLock, calls onVisibilityResume, requests fresh fix.
    mockDoc.setVisibility("hidden");
    expect(tracker.getStatus().wakeLockActive).toBe(false);
    mockDoc.setVisibility("visible");
    await Promise.resolve();
    expect(requestSpy).toHaveBeenCalledTimes(2);
    expect(onVisibilityResume).toHaveBeenCalledTimes(1);
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);

    // Stop sharing -> clearWatch, remove listener, release WakeLock, emit location:stop.
    tracker.stop();
    await Promise.resolve();
    expect(geo.clearWatch).toHaveBeenCalledTimes(1);
    expect(mockDoc.listenerCount()).toBe(0);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(ClientToServerEvents.LOCATION_STOP);

    // Restarting continues sequence monotonically (seq 2, never resets to 1).
    tracker.start();
    geo.triggerFix(makePos({ lat: 31.51, lng: 74.31, accuracy: 10, speed: 5, timestamp: Date.now() }));
    expect(volatileEmit).toHaveBeenLastCalledWith(
      ClientToServerEvents.LOCATION_UPDATE,
      expect.objectContaining({ sequence: 2 })
    );

    tracker.stop();
  });

  it("handles storage throwing (private browsing) and PERMISSION_DENIED cleanly", () => {
    const geo = createMockGeolocation();
    const { socket, volatileEmit, emit } = createMockSocket();
    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };

    const tracker = new GeoTracker({
      socket,
      getServerOffsetMs: () => 0,
      geolocation: geo.geolocation,
      wakeLock: null,
      document: null,
      storage: throwingStorage,
      getBatteryPct: async () => null,
    });

    tracker.start();
    geo.triggerFix(makePos({ lat: 31.5, lng: 74.3, accuracy: 15, speed: 0, timestamp: Date.now() }));
    expect(volatileEmit).toHaveBeenCalledTimes(1);

    // Permission denied stops watch cleanly without throwing.
    geo.triggerError({ code: 1, message: "User denied Geolocation" });
    expect(tracker.getStatus().state).toBe("PERMISSION_DENIED");
    expect(tracker.isRunning()).toBe(false);
    expect(geo.clearWatch).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();
  });
});
