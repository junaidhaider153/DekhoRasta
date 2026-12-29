import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_LOCATION_TASK_NAME } from "../tasks/locationBatchFilter";
import {
  FORCE_QUIT_LIMITATION_DISCLOSURE,
  buildBackgroundLocationOptions,
  startBackgroundLocationUpdates,
  stopBackgroundLocationUpdates,
  type BackgroundLocationRunnerAdapter,
} from "./backgroundTrackingOptions";

describe("Background foreground-service location options & lifecycle (T2.1)", () => {
  it("builds persistent Android foreground notification and non-pausing iOS options", () => {
    const opts = buildBackgroundLocationOptions();
    expect(opts.pausesUpdatesAutomatically).toBe(false);
    expect(opts.showsBackgroundLocationIndicator).toBe(true);
    expect(opts.foregroundService.notificationTitle).toContain("DekhoRasta");
    expect(opts.foregroundService.notificationBody).toContain("guardians");
    expect(opts.foregroundService.notificationColor).toBe("#10b981");
    expect(opts.foregroundService.killServiceOnDestroy).toBe(false);
    expect(FORCE_QUIT_LIMITATION_DISCLOSURE).toContain("Recent Apps");
  });

  it("starts and stops RASTALIVE_BG_LOCATION idempotently", async () => {
    let running = false;
    const adapter: BackgroundLocationRunnerAdapter = {
      hasStartedLocationUpdatesAsync: vi.fn(async () => running),
      startLocationUpdatesAsync: vi.fn(async () => {
        running = true;
      }),
      stopLocationUpdatesAsync: vi.fn(async () => {
        running = false;
      }),
    };

    const s1 = await startBackgroundLocationUpdates(adapter);
    expect(s1).toEqual({ started: true, alreadyRunning: false });
    expect(adapter.startLocationUpdatesAsync).toHaveBeenCalledWith(
      BACKGROUND_LOCATION_TASK_NAME,
      expect.objectContaining({ pausesUpdatesAutomatically: false })
    );

    const s2 = await startBackgroundLocationUpdates(adapter);
    expect(s2).toEqual({ started: true, alreadyRunning: true });
    expect(adapter.startLocationUpdatesAsync).toHaveBeenCalledTimes(1);

    const stop1 = await stopBackgroundLocationUpdates(adapter);
    expect(stop1).toEqual({ stopped: true, wasRunning: true });
    expect(adapter.stopLocationUpdatesAsync).toHaveBeenCalledWith(BACKGROUND_LOCATION_TASK_NAME);

    const stop2 = await stopBackgroundLocationUpdates(adapter);
    expect(stop2).toEqual({ stopped: true, wasRunning: false });
    expect(adapter.stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);
  });
});
