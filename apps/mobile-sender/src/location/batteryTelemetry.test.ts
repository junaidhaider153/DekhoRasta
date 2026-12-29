import { describe, expect, it } from "vitest";
import { normalizeBatteryLevel, readSafeBatteryPct } from "./batteryTelemetry";

describe("Native expo-battery telemetry normalization (T2.2)", () => {
  it("normalizes 0..1 levels to integer percentages and maps -1 / invalid values to null", () => {
    expect(normalizeBatteryLevel(-1)).toBeNull();
    expect(normalizeBatteryLevel(null)).toBeNull();
    expect(normalizeBatteryLevel(undefined)).toBeNull();
    expect(normalizeBatteryLevel(Number.NaN)).toBeNull();
    expect(normalizeBatteryLevel(1.5)).toBeNull();
    expect(normalizeBatteryLevel(0)).toBe(0);
    expect(normalizeBatteryLevel(0.114)).toBe(11);
    expect(normalizeBatteryLevel(0.116)).toBe(12);
    expect(normalizeBatteryLevel(1)).toBe(100);
  });

  it("catches OS battery API exceptions and returns null safely", async () => {
    const res = await readSafeBatteryPct({
      getBatteryLevelAsync: async () => {
        throw new Error("Battery unavailable");
      },
    });
    expect(res).toBeNull();

    const ok = await readSafeBatteryPct({
      getBatteryLevelAsync: async () => 0.674,
    });
    expect(ok).toBe(67);
  });
});
