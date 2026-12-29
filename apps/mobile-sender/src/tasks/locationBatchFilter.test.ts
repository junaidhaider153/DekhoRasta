import { describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_LOCATION_TASK_NAME,
  BackgroundFixSink,
  sanitizeLocationBatch,
} from "./locationBatchFilter";

describe("Background location task batch filter & sink (T2.1)", () => {
  it("uses the authoritative RASTALIVE_BG_LOCATION task name", () => {
    expect(BACKGROUND_LOCATION_TASK_NAME).toBe("RASTALIVE_BG_LOCATION");
  });

  it("filters NaN/infinite/out-of-bounds coords and classifies accuracy via @rastalive/contracts", () => {
    const now = Date.now();
    const res = sanitizeLocationBatch(
      [
        // Valid first fix (120m -> FIRST_FIX_APPROX <= 500m)
        {
          coords: {
            latitude: 31.520412,
            longitude: 74.358741,
            accuracy: 120,
            speed: 10.5,
            heading: 90,
          },
          timestamp: now,
        },
        // Invalid NaN latitude -> dropped
        {
          coords: { latitude: Number.NaN, longitude: 74.35, accuracy: 12 },
          timestamp: now + 1000,
        },
        // Out-of-bounds longitude -> dropped
        {
          coords: { latitude: 31.52, longitude: 185, accuracy: 12 },
          timestamp: now + 2000,
        },
        // Negative accuracy -> dropped
        {
          coords: { latitude: 31.52, longitude: 74.35, accuracy: -5 },
          timestamp: now + 3000,
        },
        // Valid subsequent high-confidence fix (14m -> HIGH), negative OS speed -> null
        {
          coords: {
            latitude: 31.521,
            longitude: 74.359,
            accuracy: 14,
            speed: -1,
            heading: -1,
          },
          timestamp: now + 5000,
        },
      ],
      false
    );

    expect(res.droppedCount).toBe(3);
    expect(res.fixes).toHaveLength(2);
    expect(res.fixes[0]?.accuracyTier).toBe("APPROXIMATE");
    expect(res.fixes[0]?.speedMps).toBe(10.5);
    expect(res.fixes[1]?.accuracyTier).toBe("HIGH");
    expect(res.fixes[1]?.speedMps).toBeNull();
    expect(res.fixes[1]?.headingDeg).toBeNull();
  });

  it("dispatches sanitized fixes to subscribers and exposes zero raw coordinates in diagnostics", () => {
    const sink = new BackgroundFixSink();
    const listener = vi.fn();
    const unsubscribe = sink.subscribe(listener);

    const now = Date.now();
    sink.ingestRawBatch([
      {
        coords: { latitude: 31.520412, longitude: 74.358741, accuracy: 15 },
        timestamp: now,
      },
      {
        coords: { latitude: 999, longitude: 74.358741, accuracy: 15 },
        timestamp: now + 1000,
      },
    ]);

    expect(listener).toHaveBeenCalledTimes(1);
    const diagnostics = sink.getDiagnostics();
    expect(diagnostics.receivedCount).toBe(1);
    expect(diagnostics.droppedCount).toBe(1);
    expect(diagnostics.lastUpdatedAtIso).toBe(new Date(now).toISOString());

    const diagJson = JSON.stringify(diagnostics);
    expect(diagJson).not.toContain("31.5204");
    expect(diagJson).not.toContain("74.3587");

    const drained = sink.drainBuffer();
    expect(drained).toHaveLength(1);
    expect(sink.drainBuffer()).toHaveLength(0);

    unsubscribe();
    sink.reset();
    expect(sink.getDiagnostics().receivedCount).toBe(0);
  });
});
