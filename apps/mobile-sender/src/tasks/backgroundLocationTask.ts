import type { LocationObject } from "expo-location";
import * as TaskManager from "expo-task-manager";
import "../runtime/mobileRuntime";
import {
  BACKGROUND_LOCATION_TASK_NAME,
  defaultBackgroundFixSink,
} from "./locationBatchFilter";

interface BackgroundLocationTaskData {
  locations?: LocationObject[];
}

/**
 * Top-level background location task registration (TRD §2 / Expo TaskManager requirement).
 * MUST execute at module import time before React mounts so headless OS wakeups succeed.
 * Importing `../runtime/mobileRuntime` ensures the BackgroundLocationUploader is subscribed
 * to `defaultBackgroundFixSink` even on headless OS background wakeups.
 * NEVER logs raw lat/lng coordinates or authentication tokens.
 */
if (!TaskManager.isTaskDefined(BACKGROUND_LOCATION_TASK_NAME)) {
  TaskManager.defineTask<BackgroundLocationTaskData>(
    BACKGROUND_LOCATION_TASK_NAME,
    async ({ data, error }) => {
      if (error) {
        // Log only redacted error metadata — never coordinates or tokens.
        console.warn("[DekhoRasta] Background location task error:", error.code);
        return;
      }

      if (!data?.locations || data.locations.length === 0) {
        return;
      }

      defaultBackgroundFixSink.ingestRawBatch(data.locations);
    }
  );
}

export { BACKGROUND_LOCATION_TASK_NAME, defaultBackgroundFixSink };
