import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SERVER_WAKEUP_MESSAGE,
  SERVER_WAKEUP_THRESHOLD_MS,
  SlowRequestTracker,
} from "./serverWakeup";

describe("Slow-request server wake-up tracker (DR-06)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses a calm, honest waking-up message and 3-second default threshold", () => {
    expect(SERVER_WAKEUP_THRESHOLD_MS).toBe(3_000);
    expect(SERVER_WAKEUP_MESSAGE.toLowerCase()).toContain("waking up");
    expect(SERVER_WAKEUP_MESSAGE.toLowerCase()).toContain("free hosting");
  });

  it("does not trigger waking-up notice when a request completes before the threshold", () => {
    const tracker = new SlowRequestTracker(3_000);
    const events: boolean[] = [];
    tracker.subscribe((v) => events.push(v));

    const end = tracker.begin();
    vi.advanceTimersByTime(2_999);
    expect(tracker.isWakingUp()).toBe(false);

    end();
    vi.advanceTimersByTime(5_000);
    expect(tracker.isWakingUp()).toBe(false);
    expect(events).toEqual([]);
  });

  it("shows waking-up notice after threshold and clears cleanly on success", async () => {
    const tracker = new SlowRequestTracker(3_000);
    const events: boolean[] = [];
    tracker.subscribe((v) => events.push(v));

    let resolveReq!: (value: string) => void;
    const req = new Promise<string>((resolve) => {
      resolveReq = resolve;
    });

    const tracked = tracker.track(req);
    vi.advanceTimersByTime(3_000);
    expect(tracker.isWakingUp()).toBe(true);

    resolveReq("ok");
    await expect(tracked).resolves.toBe("ok");
    expect(tracker.isWakingUp()).toBe(false);
    expect(events).toEqual([true, false]);
  });

  it("clears waking-up notice cleanly when the tracked request rejects with an error", async () => {
    const tracker = new SlowRequestTracker(3_000);
    let rejectReq!: (reason?: unknown) => void;
    const req = new Promise<void>((_resolve, reject) => {
      rejectReq = reject;
    });

    const tracked = tracker.track(req);
    vi.advanceTimersByTime(3_100);
    expect(tracker.isWakingUp()).toBe(true);

    rejectReq(new Error("Network timeout"));
    await expect(tracked).rejects.toThrow("Network timeout");
    expect(tracker.isWakingUp()).toBe(false);
  });

  it("handles concurrent requests and cancels pending timers on dispose", () => {
    const tracker = new SlowRequestTracker(3_000);
    const end1 = tracker.begin();
    const end2 = tracker.begin();

    vi.advanceTimersByTime(3_000);
    expect(tracker.isWakingUp()).toBe(true);

    // First request finishes (and calling end1 twice is idempotent): still waking up while req2 is pending.
    end1();
    end1();
    expect(tracker.isWakingUp()).toBe(true);
    expect(tracker.getActiveCount()).toBe(1);

    // Second request finishes -> clears immediately.
    end2();
    expect(tracker.isWakingUp()).toBe(false);
    expect(tracker.getActiveCount()).toBe(0);

    // Dispose cancels any pending timer so unmounted components never fire callbacks.
    const listener = vi.fn();
    tracker.subscribe(listener);
    tracker.begin();
    tracker.dispose();
    vi.advanceTimersByTime(10_000);
    expect(listener).not.toHaveBeenCalled();
  });
});
