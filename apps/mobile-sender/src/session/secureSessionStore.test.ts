import { describe, expect, it, vi } from "vitest";
import { parseJoinCredentialInput } from "../api/mobileApiClient";
import type { BackgroundLocationRunnerAdapter } from "../location/backgroundTrackingOptions";
import {
  MobileSessionManager,
  type MobileTripSession,
  type SecureStoreAdapter,
} from "./secureSessionStore";
import { executeEndOrKillTrip, executeLeaveTrip } from "./tripLifecycle";

function createMemorySecureStore(): SecureStoreAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItemAsync: async (key) => data.get(key) ?? null,
    setItemAsync: async (key, val) => {
      data.set(key, val);
    },
    deleteItemAsync: async (key) => {
      data.delete(key);
    },
  };
}

function makeSampleSession(overrides: Partial<MobileTripSession> = {}): MobileTripSession {
  return {
    roomId: "11111111-1111-4111-8111-111111111111",
    participantId: "22222222-2222-4222-8222-222222222222",
    sessionToken: "eyJhbGciOiJIUzI1NiJ9.secretPayload.sig",
    role: "CREATOR",
    mode: "CONVOY",
    title: "Lahore Convoy",
    shortCode: "K7M4P9",
    inviteUrl: "https://dekhorasta.vercel.app/join#t=secret192bitTokenValueXYZ123456",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    lastSequence: 0,
    apiBaseUrl: "https://dekhorasta.onrender.com",
    ...overrides,
  };
}

describe("Encrypted session persistence & offline End/Kill/Leave safety (T2.2)", () => {
  it("saves, loads, advances monotonic sequence, auto-wipes expired sessions, and wipes cleanly", async () => {
    const store = createMemorySecureStore();
    const mgr = new MobileSessionManager(store);

    const session = makeSampleSession();
    await mgr.saveSession(session);
    expect(await mgr.loadSession()).toEqual(session);

    await mgr.updateSequence(7);
    expect((await mgr.loadSession())?.lastSequence).toBe(7);

    // Lower sequence must not overwrite higher sequence.
    await mgr.updateSequence(3);
    expect((await mgr.loadSession())?.lastSequence).toBe(7);

    // Expired session is automatically wiped on load.
    const expiredLoaded = await mgr.loadSession(Date.parse(session.expiresAt) + 1_000);
    expect(expiredLoaded).toBeNull();
    expect(store.data.size).toBe(0);
  });

  it("preserves expo-secure-store session when End/Kill or Leave fails due to offline network error", async () => {
    const store = createMemorySecureStore();
    const mgr = new MobileSessionManager(store);
    const session = makeSampleSession();
    await mgr.saveSession(session);

    const runner: BackgroundLocationRunnerAdapter = {
      hasStartedLocationUpdatesAsync: vi.fn(async () => true),
      startLocationUpdatesAsync: vi.fn(async () => undefined),
      stopLocationUpdatesAsync: vi.fn(async () => undefined),
    };
    const disconnectSocket = vi.fn();
    const offlineFetch = vi.fn(async () => {
      throw new Error("Network down");
    }) as unknown as typeof fetch;

    const killOutcome = await executeEndOrKillTrip(session, "KILL", {
      sessionManager: mgr,
      locationRunner: runner,
      disconnectSocket,
      fetchImpl: offlineFetch,
    });
    expect(killOutcome.ok).toBe(false);
    if (!killOutcome.ok) {
      expect(killOutcome.retryable).toBe(true);
      expect(killOutcome.sessionWiped).toBe(false);
    }
    expect(await mgr.loadSession()).not.toBeNull();
    expect(disconnectSocket).not.toHaveBeenCalled();

    const leaveOutcome = await executeLeaveTrip(session, {
      sessionManager: mgr,
      locationRunner: runner,
      disconnectSocket,
      fetchImpl: offlineFetch,
    });
    expect(leaveOutcome.ok).toBe(false);
    expect(await mgr.loadSession()).not.toBeNull();
  });

  it("wipes expo-secure-store and stops background task once Kill Room succeeds", async () => {
    const store = createMemorySecureStore();
    const mgr = new MobileSessionManager(store);
    const session = makeSampleSession();
    await mgr.saveSession(session);

    const runner: BackgroundLocationRunnerAdapter = {
      hasStartedLocationUpdatesAsync: vi.fn(async () => true),
      startLocationUpdatesAsync: vi.fn(async () => undefined),
      stopLocationUpdatesAsync: vi.fn(async () => undefined),
    };
    const disconnectSocket = vi.fn();
    const okFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          roomId: session.roomId,
          status: "KILLED",
          endedAt: new Date().toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const outcome = await executeEndOrKillTrip(session, "KILL", {
      sessionManager: mgr,
      locationRunner: runner,
      disconnectSocket,
      fetchImpl: okFetch,
    });

    expect(outcome).toEqual({ ok: true, status: "KILLED" });
    expect(disconnectSocket).toHaveBeenCalledTimes(1);
    expect(runner.stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);
    expect(await mgr.loadSession()).toBeNull();
  });

  it("parses 6-char short codes and #t= invite links cleanly", () => {
    expect(parseJoinCredentialInput(" k7m4p9 ")).toEqual({ kind: "code", value: "K7M4P9" });
    expect(
      parseJoinCredentialInput("https://dekhorasta.vercel.app/join#t=AbCdEfGhIjKlMnOpQrStUvWx")
    ).toEqual({ kind: "token", value: "AbCdEfGhIjKlMnOpQrStUvWx" });
    expect(parseJoinCredentialInput("bad")).toBeNull();
  });
});
