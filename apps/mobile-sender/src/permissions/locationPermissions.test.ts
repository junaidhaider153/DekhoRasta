import { describe, expect, it, vi } from "vitest";
import {
  evaluatePermissionSnapshot,
  requestLocationPermissionsSequentially,
  type LocationPermissionAdapter,
  type RawPermissionResponse,
} from "./locationPermissions";

function createMockAdapter(state: {
  fg: RawPermissionResponse;
  bg: RawPermissionResponse;
  onRequestFg?: () => RawPermissionResponse;
  onRequestBg?: () => RawPermissionResponse;
}): LocationPermissionAdapter & {
  requestForegroundPermissionsAsync: ReturnType<typeof vi.fn>;
  requestBackgroundPermissionsAsync: ReturnType<typeof vi.fn>;
  openSettings: ReturnType<typeof vi.fn>;
} {
  let fg = state.fg;
  let bg = state.bg;

  const requestForegroundPermissionsAsync = vi.fn(async () => {
    if (state.onRequestFg) fg = state.onRequestFg();
    return fg;
  });
  const requestBackgroundPermissionsAsync = vi.fn(async () => {
    if (state.onRequestBg) bg = state.onRequestBg();
    return bg;
  });
  const openSettings = vi.fn(async () => undefined);

  return {
    getForegroundPermissionsAsync: async () => fg,
    requestForegroundPermissionsAsync,
    getBackgroundPermissionsAsync: async () => bg,
    requestBackgroundPermissionsAsync,
    openSettings,
  };
}

describe("Sequential location permission manager (T2.1)", () => {
  it("requests foreground first, confirms rationale, then requests background to reach READY", async () => {
    const order: string[] = [];
    const adapter = createMockAdapter({
      fg: { status: "undetermined", canAskAgain: true },
      bg: { status: "undetermined", canAskAgain: true },
      onRequestFg: () => {
        order.push("fg");
        return { status: "granted", canAskAgain: true, accuracy: "fine" };
      },
      onRequestBg: () => {
        order.push("bg");
        return { status: "granted", canAskAgain: true };
      },
    });

    const result = await requestLocationPermissionsSequentially(adapter, {
      confirmBackgroundRationale: async () => {
        order.push("rationale");
        return true;
      },
    });

    expect(order).toEqual(["fg", "rationale", "bg"]);
    expect(result.readiness).toBe("READY");
    expect(result.shouldOpenSettings).toBe(false);
  });

  it("never requests background permission when foreground is denied", async () => {
    const adapter = createMockAdapter({
      fg: { status: "undetermined", canAskAgain: true },
      bg: { status: "undetermined", canAskAgain: true },
      onRequestFg: () => ({ status: "denied", canAskAgain: false }),
    });

    const result = await requestLocationPermissionsSequentially(adapter);
    expect(adapter.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(adapter.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(result.readiness).toBe("DENIED_OPEN_SETTINGS");
    expect(result.shouldOpenSettings).toBe(true);
  });

  it("stops cleanly in NEEDS_BACKGROUND when user declines rationale before OS background prompt", async () => {
    const adapter = createMockAdapter({
      fg: { status: "granted", canAskAgain: true, accuracy: "fine" },
      bg: { status: "undetermined", canAskAgain: true },
    });

    const result = await requestLocationPermissionsSequentially(adapter, {
      confirmBackgroundRationale: async () => false,
    });

    expect(adapter.requestBackgroundPermissionsAsync).not.toHaveBeenCalled();
    expect(result.readiness).toBe("NEEDS_BACKGROUND");
    expect(result.shouldOpenSettings).toBe(false);
  });

  it("detects Android Precise Location downgrade (coarse) and partial foreground-only denial", () => {
    const coarse = evaluatePermissionSnapshot(
      { status: "granted", canAskAgain: true, accuracy: "coarse" },
      { status: "granted", canAskAgain: true }
    );
    expect(coarse.readiness).toBe("NEEDS_PRECISE");
    expect(coarse.shouldOpenSettings).toBe(true);

    const fgOnlyBlocked = evaluatePermissionSnapshot(
      { status: "granted", canAskAgain: true, accuracy: "fine" },
      { status: "denied", canAskAgain: false }
    );
    expect(fgOnlyBlocked.readiness).toBe("DENIED_OPEN_SETTINGS");
    expect(fgOnlyBlocked.shouldOpenSettings).toBe(true);
  });
});
