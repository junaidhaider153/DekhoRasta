import { useEffect, useState } from "react";

export const SERVER_WAKEUP_THRESHOLD_MS = 3_000;

export const SERVER_WAKEUP_MESSAGE =
  "Server is waking up — this can take up to a minute on free hosting. Please wait and avoid submitting again.";

export type WakeupListener = (wakingUp: boolean) => void;

/**
 * Pure, timer-driven slow-request tracker (framework-agnostic for deterministic unit testing).
 * Transitions `isWakingUp` to true once any tracked request stays pending past `thresholdMs`,
 * and resets immediately to false once all tracked requests finish (success or error).
 */
export class SlowRequestTracker {
  private readonly thresholdMs: number;
  private readonly listeners = new Set<WakeupListener>();
  private activeCount = 0;
  private wakingUp = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(thresholdMs: number = SERVER_WAKEUP_THRESHOLD_MS) {
    this.thresholdMs = thresholdMs;
  }

  public isWakingUp(): boolean {
    return this.wakingUp;
  }

  public getActiveCount(): number {
    return this.activeCount;
  }

  public subscribe(listener: WakeupListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setWakingUp(next: boolean): void {
    if (this.wakingUp === next) return;
    this.wakingUp = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Marks a request as started; returns an idempotent `end()` callback to call on settle/error.
   */
  public begin(): () => void {
    if (this.disposed) {
      return () => undefined;
    }

    this.activeCount += 1;
    if (this.activeCount === 1 && !this.wakingUp && this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!this.disposed && this.activeCount > 0) {
          this.setWakingUp(true);
        }
      }, this.thresholdMs);
    }

    let ended = false;
    return () => {
      if (ended || this.disposed) return;
      ended = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (this.activeCount === 0) {
        this.clearTimer();
        this.setWakingUp(false);
      }
    };
  }

  /**
   * Convenience wrapper around any Promise that clears the waking-up state on both resolve and reject.
   */
  public async track<T>(promise: Promise<T>): Promise<T> {
    const end = this.begin();
    try {
      return await promise;
    } finally {
      end();
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.activeCount = 0;
    this.clearTimer();
    this.setWakingUp(false);
    this.listeners.clear();
  }
}

/**
 * React hook returning true when `pending` remains true past `thresholdMs` (default 3s),
 * resetting immediately when `pending` becomes false or the component unmounts.
 */
export function useServerWakeupNotice(
  pending: boolean,
  thresholdMs: number = SERVER_WAKEUP_THRESHOLD_MS
): boolean {
  const [wakingUp, setWakingUp] = useState(false);

  useEffect(() => {
    if (!pending) {
      setWakingUp(false);
      return;
    }

    const tracker = new SlowRequestTracker(thresholdMs);
    const unsub = tracker.subscribe(setWakingUp);
    const end = tracker.begin();

    return () => {
      end();
      unsub();
      tracker.dispose();
    };
  }, [pending, thresholdMs]);

  return wakingUp;
}
