export interface BatteryReaderAdapter {
  getBatteryLevelAsync(): Promise<number>;
}

/**
 * Normalizes Expo Battery `getBatteryLevelAsync()` (`0..1`, or `-1` on simulator/unavailable)
 * into an integer percentage `0..100` or `null`.
 */
export function normalizeBatteryLevel(rawLevel: number | null | undefined): number | null {
  if (typeof rawLevel !== "number" || !Number.isFinite(rawLevel)) {
    return null;
  }
  if (rawLevel < 0 || rawLevel > 1) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(rawLevel * 100)));
}

export async function readSafeBatteryPct(adapter: BatteryReaderAdapter): Promise<number | null> {
  try {
    const raw = await adapter.getBatteryLevelAsync();
    return normalizeBatteryLevel(raw);
  } catch {
    return null;
  }
}
