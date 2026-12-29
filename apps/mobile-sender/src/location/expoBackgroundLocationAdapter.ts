import * as Location from "expo-location";
import type {
  BackgroundLocationOptions,
  BackgroundLocationRunnerAdapter,
} from "./backgroundTrackingOptions";

export function createExpoBackgroundLocationAdapter(): BackgroundLocationRunnerAdapter {
  return {
    hasStartedLocationUpdatesAsync(taskName: string) {
      return Location.hasStartedLocationUpdatesAsync(taskName);
    },
    startLocationUpdatesAsync(taskName: string, options: BackgroundLocationOptions) {
      return Location.startLocationUpdatesAsync(taskName, options);
    },
    stopLocationUpdatesAsync(taskName: string) {
      return Location.stopLocationUpdatesAsync(taskName);
    },
  };
}
