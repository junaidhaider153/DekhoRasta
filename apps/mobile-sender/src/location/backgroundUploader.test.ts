import { describe, expect, it, vi } from "vitest";
import {
  MobileSessionManager,
  type MobileTripSession,
  type SecureStoreAdapter,
} from "../session/secureSessionStore";
import type { SanitizedBackgroundFix } from "../tasks/locationBatchFilter";
import type { BackgroundLocationRunnerAdapter } from "./backgroundTrackingOptions";
import {
  BackgroundLocationUploader,
  computeAdaptiveIntervalMs,
} from "./backgroundUploader";

function createTestDeps(options: {
  session?: MobileTripSession | null;
  batteryLevel?: number;
  nowRef?: { value: number };
  fetchImpl: typeof fetch;
}) {
  const data = new Map<string, string>();
  const store: SecureStoreAdapter = {
    getItemAsync: async (k) => data.get(k) ?? null,
    setItemAsync: async (k, v) => {
      data.set(k, v);
    },
    deleteItemAsync: async (k) => {
      data.delete(k);
    },
  };
  const sessionManager = new MobileSessionManager(store);
  const defaultSession: MobileTripSession = {
    roomId: "11111111-1111-4111-8111-111111111111",
    participantId: "22222222-2222-4222-8222-222222222222",
    sessionToken: "eyJhbGciOiJIUzI1NiJ9.superSecretTokenPayload.sig",
    role: "CREATOR",
    mode: "SAFE_TRIP",
    title: "Evening Commute",
    shortCode: null,
    inviteUrl: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    lastSequence: 0,
    apiBaseUrl: "https://dekhorasta.onrender.com",
  };

  let running = true;
  const locationRunner: BackgroundLocationRunnerAdapter = {
    hasStartedLocationUpdatesAsync: vi.fn(async () => running),
    startLocationUpdatesAsync: vi.fn(async () => {
      running = true;
    }),
    stopLocationUpdatesAsync: vi.fn(async () => {
      running = false;
    }),
  };

  const nowRef = options.nowRef ?? { value: Date.now() };
  const uploader = new BackgroundLocationUploader({
    sessionManager,
    batteryAdapter: { getBatteryLevelAsync: async () => options.batteryLevel ?? 0.54 },
    locationRunner,
    fetchImpl: options.fetchImpl,
    now: () => nowRef.value,
  });

  return {
    uploader,
    sessionManager,
    locationRunner,
    nowRef,
    seedSession: async () => {
      const target = options.session === undefined ? defaultSession : options.session;
      if (target) await sessionManager.saveSession(target);
      return target;
    },
  };
}

function makeFix(overrides: Partial<SanitizedBackgroundFix> = {}): SanitizedBackgroundFix {
  return {
    lat: 31.520412,
    lng: 74.358741,
    accuracyM: 12,
    speedMps: 12,
    headingDeg: 90,
    capturedAt: new Date().toISOString(),
    accuracyTier: "HIGH",
    ...overrides,
  };
}

describe("BackgroundLocationUploader cadence, coalescing, battery, and terminal auto-stop (T2.2)", () => {
  it("computes adaptive cadence intervals (3s highway / 5s slow / 10s stationary)", () => {
    expect(computeAdaptiveIntervalMs(12)).toBe(3_000);
    expect(computeAdaptiveIntervalMs(2)).toBe(5_000);
    expect(computeAdaptiveIntervalMs(0.2)).toBe(10_000);
    expect(computeAdaptiveIntervalMs(null)).toBe(10_000);
  });

  it("coalesces bursts to freshest fix, attaches normalized battery %, enforces adaptive cadence, and advances monotonic sequence", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sentBodies.push(parsed);
      return new Response(
        JSON.stringify({
          location: {
            participantId: "22222222-2222-4222-8222-222222222222",
            lat: parsed["lat"],
            lng: parsed["lng"],
            accuracyM: parsed["accuracyM"],
            speedMps: parsed["speedMps"] ?? null,
            headingDeg: parsed["headingDeg"] ?? null,
            batteryPct: parsed["batteryPct"] ?? null,
            sequence: parsed["sequence"],
            capturedAt: parsed["capturedAt"],
            receivedAt: new Date().toISOString(),
          },
          roomStateVersion: 2,
          serverTimestamp: new Date().toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const nowRef = { value: Date.now() };
    const { uploader, sessionManager, seedSession } = createTestDeps({
      batteryLevel: 0.114,
      nowRef,
      fetchImpl: mockFetch,
    });
    await seedSession();

    // Batch of 2 fixes -> coalesced to freshest fix (lat 31.522), sequence = 1, batteryPct = 11.
    const ok1 = await uploader.ingestFixes([
      makeFix({ lat: 31.520412, capturedAt: new Date(nowRef.value - 1000).toISOString() }),
      makeFix({ lat: 31.522, capturedAt: new Date(nowRef.value).toISOString(), speedMps: 10 }),
    ]);
    expect(ok1).toBe(true);
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]?.["lat"]).toBe(31.522);
    expect(sentBodies[0]?.["sequence"]).toBe(1);
    expect(sentBodies[0]?.["batteryPct"]).toBe(11);
    expect((await sessionManager.loadSession(nowRef.value))?.lastSequence).toBe(1);

    // 1 second later (< 3s highway cadence) -> deferred cleanly (0 extra HTTP calls).
    nowRef.value += 1_000;
    const deferred = await uploader.ingestFixes([
      makeFix({ lat: 31.523, capturedAt: new Date(nowRef.value).toISOString(), speedMps: 10 }),
    ]);
    expect(deferred).toBe(false);
    expect(sentBodies).toHaveLength(1);

    // 3.5 seconds after first upload -> allowed, sequence = 2.
    nowRef.value += 2_500;
    const ok2 = await uploader.ingestFixes([
      makeFix({ lat: 31.524, capturedAt: new Date(nowRef.value).toISOString(), speedMps: 10 }),
    ]);
    expect(ok2).toBe(true);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]?.["sequence"]).toBe(2);
  });

  it("auto-stops RASTALIVE_BG_LOCATION and wipes expo-secure-store on terminal 401/403/410 with zero coordinate/token logging", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const mockFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            error: { code: "TRIP_ENDED", message: "This trip room has ended or expired." },
          }),
          { status: 410, headers: { "Content-Type": "application/json" } }
        );
      }) as unknown as typeof fetch;

      const { uploader, sessionManager, locationRunner, seedSession } = createTestDeps({
        fetchImpl: mockFetch,
      });
      await seedSession();

      const terminalSpy = vi.fn();
      uploader.onTerminalStop(terminalSpy);

      const ok = await uploader.ingestFixes([makeFix()]);
      expect(ok).toBe(false);
      expect(locationRunner.stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);
      expect(await sessionManager.loadSession()).toBeNull();
      expect(terminalSpy).toHaveBeenCalledWith(
        "TRIP_ENDED",
        "This trip room has ended or expired."
      );

      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ].join(" ");
      expect(allLogs).not.toContain("31.520412");
      expect(allLogs).not.toContain("74.358741");
      expect(allLogs).not.toContain("superSecretTokenPayload");
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
