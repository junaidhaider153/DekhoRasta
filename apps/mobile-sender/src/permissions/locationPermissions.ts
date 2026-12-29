export type SimplePermissionStatus = "undetermined" | "granted" | "denied";
export type LocationAccuracyLevel = "full" | "reduced" | "unknown";

export interface RawPermissionResponse {
  status: SimplePermissionStatus;
  canAskAgain: boolean;
  /** Android reports "fine" | "coarse"; iOS reports "full" | "reduced" when available. */
  accuracy?: "fine" | "coarse" | "full" | "reduced" | "none" | undefined;
}

export type PermissionReadiness =
  | "READY"
  | "NEEDS_FOREGROUND"
  | "NEEDS_BACKGROUND"
  | "NEEDS_PRECISE"
  | "DENIED_OPEN_SETTINGS";

export interface LocationPermissionSnapshot {
  foreground: SimplePermissionStatus;
  background: SimplePermissionStatus;
  precise: LocationAccuracyLevel;
  canAskAgainForeground: boolean;
  canAskAgainBackground: boolean;
  readiness: PermissionReadiness;
  guidanceTitle: string;
  guidanceBody: string;
  shouldOpenSettings: boolean;
}

export interface LocationPermissionAdapter {
  getForegroundPermissionsAsync(): Promise<RawPermissionResponse>;
  requestForegroundPermissionsAsync(): Promise<RawPermissionResponse>;
  getBackgroundPermissionsAsync(): Promise<RawPermissionResponse>;
  requestBackgroundPermissionsAsync(): Promise<RawPermissionResponse>;
  openSettings(): Promise<void>;
}

export function normalizeAccuracyLevel(
  raw: RawPermissionResponse["accuracy"]
): LocationAccuracyLevel {
  if (raw === "fine" || raw === "full") return "full";
  if (raw === "coarse" || raw === "reduced" || raw === "none") return "reduced";
  return "unknown";
}

export function evaluatePermissionSnapshot(
  fg: RawPermissionResponse,
  bg: RawPermissionResponse
): LocationPermissionSnapshot {
  const precise = normalizeAccuracyLevel(fg.accuracy);

  if (fg.status !== "granted") {
    const blocked = fg.status === "denied" && !fg.canAskAgain;
    return {
      foreground: fg.status,
      background: bg.status,
      precise,
      canAskAgainForeground: fg.canAskAgain,
      canAskAgainBackground: bg.canAskAgain,
      readiness: blocked ? "DENIED_OPEN_SETTINGS" : "NEEDS_FOREGROUND",
      guidanceTitle: blocked ? "Location permission blocked" : "Step 1: Allow location while using",
      guidanceBody: blocked
        ? "Location access was denied. Open OS Settings and allow Location access for DekhoRasta."
        : "DekhoRasta needs While Using location first so you can share your live Safe Trip position.",
      shouldOpenSettings: blocked,
    };
  }

  if (precise === "reduced") {
    return {
      foreground: fg.status,
      background: bg.status,
      precise,
      canAskAgainForeground: fg.canAskAgain,
      canAskAgainBackground: bg.canAskAgain,
      readiness: "NEEDS_PRECISE",
      guidanceTitle: "Turn on Precise Location",
      guidanceBody:
        "Approximate location is active. Enable Precise Location in OS Settings so DekhoRasta can track your route accurately.",
      shouldOpenSettings: true,
    };
  }

  if (bg.status !== "granted") {
    const blocked = bg.status === "denied" && !bg.canAskAgain;
    return {
      foreground: fg.status,
      background: bg.status,
      precise,
      canAskAgainForeground: fg.canAskAgain,
      canAskAgainBackground: bg.canAskAgain,
      readiness: blocked ? "DENIED_OPEN_SETTINGS" : "NEEDS_BACKGROUND",
      guidanceTitle: blocked
        ? "Background access needs OS Settings"
        : "Step 2: Allow background ('Always') access",
      guidanceBody: blocked
        ? "Only While Using access is enabled. Open OS Settings -> Location and select 'Allow all the time' (Android) or 'Always' (iOS) so tracking keeps working when your screen locks."
        : "Allow 'All the time' / 'Always' so DekhoRasta can keep sharing your Safe Trip while your screen is locked. No permanent location history is kept.",
      shouldOpenSettings: blocked,
    };
  }

  return {
    foreground: fg.status,
    background: bg.status,
    precise,
    canAskAgainForeground: fg.canAskAgain,
    canAskAgainBackground: bg.canAskAgain,
    readiness: "READY",
    guidanceTitle: "Ready for locked-screen Safe Trips",
    guidanceBody:
      "Foreground, Background ('Always'), and Precise location are all enabled for active trips.",
    shouldOpenSettings: false,
  };
}

export async function readLocationPermissions(
  adapter: LocationPermissionAdapter
): Promise<LocationPermissionSnapshot> {
  const [fg, bg] = await Promise.all([
    adapter.getForegroundPermissionsAsync(),
    adapter.getBackgroundPermissionsAsync(),
  ]);
  return evaluatePermissionSnapshot(fg, bg);
}

export interface SequentialPermissionOptions {
  /**
   * Optional plain-language rationale gate shown AFTER foreground grant and BEFORE OS background prompt.
   * Return false if the user declines to proceed to the background prompt.
   */
  confirmBackgroundRationale?: () => Promise<boolean>;
}

/**
 * Sequential foreground -> background permission flow required by Android 11+ and iOS (TRD §2).
 * Never requests background location before foreground permission is granted.
 */
export async function requestLocationPermissionsSequentially(
  adapter: LocationPermissionAdapter,
  options: SequentialPermissionOptions = {}
): Promise<LocationPermissionSnapshot> {
  let fg = await adapter.getForegroundPermissionsAsync();
  if (fg.status !== "granted") {
    fg = await adapter.requestForegroundPermissionsAsync();
  }

  if (fg.status !== "granted") {
    const bg = await adapter.getBackgroundPermissionsAsync();
    return evaluatePermissionSnapshot(fg, bg);
  }

  if (normalizeAccuracyLevel(fg.accuracy) === "reduced") {
    const bg = await adapter.getBackgroundPermissionsAsync();
    return evaluatePermissionSnapshot(fg, bg);
  }

  let bg = await adapter.getBackgroundPermissionsAsync();
  if (bg.status !== "granted") {
    if (options.confirmBackgroundRationale) {
      const proceed = await options.confirmBackgroundRationale();
      if (!proceed) {
        return evaluatePermissionSnapshot(fg, bg);
      }
    }
    bg = await adapter.requestBackgroundPermissionsAsync();
  }

  return evaluatePermissionSnapshot(fg, bg);
}
