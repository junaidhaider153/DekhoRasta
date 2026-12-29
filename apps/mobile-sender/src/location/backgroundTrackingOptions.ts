import { BACKGROUND_LOCATION_TASK_NAME } from "../tasks/locationBatchFilter";

/**
 * Matches Expo Location.Accuracy.High (4) without importing native Expo runtime into unit tests.
 */
export const HIGH_ACCURACY_ENUM_VALUE = 4;

export interface ForegroundServiceNotificationConfig {
  notificationTitle: string;
  notificationBody: string;
  notificationColor: string;
  killServiceOnDestroy: boolean;
}

export interface BackgroundLocationOptions {
  accuracy: number;
  timeInterval: number;
  distanceInterval: number;
  deferredUpdatesInterval: number;
  deferredUpdatesDistance: number;
  showsBackgroundLocationIndicator: boolean;
  pausesUpdatesAutomatically: boolean;
  foregroundService: ForegroundServiceNotificationConfig;
}

export interface BackgroundLocationRunnerAdapter {
  hasStartedLocationUpdatesAsync(taskName: string): Promise<boolean>;
  startLocationUpdatesAsync(taskName: string, options: BackgroundLocationOptions): Promise<void>;
  stopLocationUpdatesAsync(taskName: string): Promise<void>;
}

export const FORCE_QUIT_LIMITATION_DISCLOSURE =
  "Swiping DekhoRasta away from Recent Apps stops background location sharing until you open the app again. Keep DekhoRasta running in the background during your Safe Trip.";

export function buildBackgroundLocationOptions(
  overrides: Partial<BackgroundLocationOptions> = {}
): BackgroundLocationOptions {
  return {
    accuracy: overrides.accuracy ?? HIGH_ACCURACY_ENUM_VALUE,
    timeInterval: overrides.timeInterval ?? 5_000,
    distanceInterval: overrides.distanceInterval ?? 10,
    deferredUpdatesInterval: overrides.deferredUpdatesInterval ?? 0,
    deferredUpdatesDistance: overrides.deferredUpdatesDistance ?? 0,
    showsBackgroundLocationIndicator: overrides.showsBackgroundLocationIndicator ?? true,
    pausesUpdatesAutomatically: overrides.pausesUpdatesAutomatically ?? false,
    foregroundService: {
      notificationTitle:
        overrides.foregroundService?.notificationTitle ?? "DekhoRasta · Safe Trip Active",
      notificationBody:
        overrides.foregroundService?.notificationBody ??
        "Sharing your live location with your chosen guardians. Tap to open or stop.",
      notificationColor: overrides.foregroundService?.notificationColor ?? "#10b981",
      killServiceOnDestroy: overrides.foregroundService?.killServiceOnDestroy ?? false,
    },
  };
}

export async function startBackgroundLocationUpdates(
  adapter: BackgroundLocationRunnerAdapter,
  overrides: Partial<BackgroundLocationOptions> = {}
): Promise<{ started: boolean; alreadyRunning: boolean }> {
  const alreadyRunning = await adapter.hasStartedLocationUpdatesAsync(
    BACKGROUND_LOCATION_TASK_NAME
  );
  if (alreadyRunning) {
    return { started: true, alreadyRunning: true };
  }

  const options = buildBackgroundLocationOptions(overrides);
  await adapter.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME, options);
  return { started: true, alreadyRunning: false };
}

export async function stopBackgroundLocationUpdates(
  adapter: BackgroundLocationRunnerAdapter
): Promise<{ stopped: boolean; wasRunning: boolean }> {
  const wasRunning = await adapter.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME);
  if (!wasRunning) {
    return { stopped: true, wasRunning: false };
  }

  await adapter.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK_NAME);
  return { stopped: true, wasRunning: true };
}
