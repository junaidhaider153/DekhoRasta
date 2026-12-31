import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiClientError,
  DEFAULT_API_TIMEOUT_MS,
  createTrip,
  getTripState,
  joinTrip,
  mapErrorToUiState,
} from "./apiClient";
import { SlowRequestTracker } from "./serverWakeup";

function createHangingAbortableFetch() {
  const signals: Array<AbortSignal | undefined> = [];
  const fetchMock = vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      signals.push(init?.signal ?? undefined);
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig) {
          if (sig.aborted) {
            reject(new DOMException("The operation was aborted.", "AbortError"));
            return;
          }
          sig.addEventListener(
            "abort",
            () => {
              reject(new DOMException("The operation was aborted.", "AbortError"));
            },
            { once: true }
          );
        }
      });
    }
  );
  return { fetchMock, signals };
}

describe("apiClient request timeouts & cold-start headroom (DR-10)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("defaults to a 75-second timeout to give Render Free cold starts headroom", () => {
    expect(DEFAULT_API_TIMEOUT_MS).toBe(75_000);
  });

  it("aborts a stalled request after timeoutMs and throws a distinct REQUEST_TIMEOUT error", async () => {
    const { fetchMock, signals } = createHangingAbortableFetch();

    const promise = getTripState(
      "11111111-1111-4111-8111-111111111111",
      "test-session-token",
      { timeoutMs: 5_000, fetchImpl: fetchMock as unknown as typeof fetch }
    );
    const settled = promise.catch((err: unknown) => err);

    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(signals[0]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]?.aborted).toBe(true);

    const err = await settled;
    expect(err).toBeInstanceOf(ApiClientError);
    const apiErr = err as ApiClientError;
    expect(apiErr.code).toBe("REQUEST_TIMEOUT");
    expect(apiErr.status).toBe(0);
    expect(apiErr.message.toLowerCase()).toContain("timed out");
    expect(vi.getTimerCount()).toBe(0);

    const timeoutUi = mapErrorToUiState("REQUEST_TIMEOUT");
    const networkUi = mapErrorToUiState("NETWORK_ERROR");
    expect(timeoutUi.title).not.toBe(networkUi.title);
    expect(timeoutUi.clearSession).toBe(false);
    expect(timeoutUi.recoverable).toBe(true);
  });

  it("never auto-retries createTrip or joinTrip when a timeout occurs", async () => {
    const createHarness = createHangingAbortableFetch();
    const createPromise = createTrip(
      {
        mode: "CONVOY",
        title: "Timeout Safety Convoy",
        creatorDisplayName: "Driver One",
        vehicleType: "CAR",
        ttlHours: 4,
      },
      { timeoutMs: 2_000, fetchImpl: createHarness.fetchMock as unknown as typeof fetch }
    ).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(10_000);
    const createErr = await createPromise;
    expect(createErr).toBeInstanceOf(ApiClientError);
    expect((createErr as ApiClientError).code).toBe("REQUEST_TIMEOUT");
    expect(createHarness.fetchMock).toHaveBeenCalledTimes(1);

    const joinHarness = createHangingAbortableFetch();
    const joinPromise = joinTrip(
      {
        shortCode: "K7M4P9",
        displayName: "Driver Two",
        requestedRole: "TRAVELER",
        vehicleType: "CAR",
      },
      { timeoutMs: 2_000, fetchImpl: joinHarness.fetchMock as unknown as typeof fetch }
    ).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(10_000);
    const joinErr = await joinPromise;
    expect(joinErr).toBeInstanceOf(ApiClientError);
    expect((joinErr as ApiClientError).code).toBe("REQUEST_TIMEOUT");
    expect(joinHarness.fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timeout timer cleanly when a fast response succeeds", async () => {
    const snapshot = {
      roomId: "11111111-1111-4111-8111-111111111111",
      mode: "CONVOY",
      status: "ACTIVE",
      title: "Fast Convoy",
      shortCode: "K7M4P9",
      expiresAt: "2026-12-31T20:00:00.000Z",
      serverTime: "2026-12-31T16:00:00.000Z",
      version: 1,
      viewerCount: 0,
      destination: null,
      participants: [],
      activeFlares: [],
      activeGuidePins: [],
      activeSafetyAlerts: [],
    };

    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify(snapshot), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const result = await getTripState(snapshot.roomId, "session-jwt", {
      timeoutMs: 75_000,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.roomId).toBe(snapshot.roomId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // No leaked timeout timers remain after resolution.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps generic network failures distinct from REQUEST_TIMEOUT", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });

    const err = await getTripState(
      "11111111-1111-4111-8111-111111111111",
      "session-jwt",
      { timeoutMs: 5_000, fetchImpl: fetchMock as unknown as typeof fetch }
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiClientError);
    expect((err as ApiClientError).code).toBe("NETWORK_ERROR");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the DR-06 SlowRequestTracker waking-up notice when a request times out", async () => {
    const { fetchMock } = createHangingAbortableFetch();
    const tracker = new SlowRequestTracker(3_000);

    const tracked = tracker
      .track(
        getTripState("11111111-1111-4111-8111-111111111111", "session-jwt", {
          timeoutMs: 10_000,
          fetchImpl: fetchMock as unknown as typeof fetch,
        })
      )
      .catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(tracker.isWakingUp()).toBe(true);
    expect(tracker.getActiveCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(7_000);
    const err = await tracked;
    expect(err).toBeInstanceOf(ApiClientError);
    expect((err as ApiClientError).code).toBe("REQUEST_TIMEOUT");
    expect(tracker.isWakingUp()).toBe(false);
    expect(tracker.getActiveCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
