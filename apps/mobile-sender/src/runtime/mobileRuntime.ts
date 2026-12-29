import { BackgroundLocationUploader } from "../location/backgroundUploader";
import { createExpoBackgroundLocationAdapter } from "../location/expoBackgroundLocationAdapter";
import { createExpoBatteryAdapter } from "../location/expoBatteryAdapter";
import { createExpoSecureStoreAdapter } from "../session/expoSecureStoreAdapter";
import { MobileSessionManager } from "../session/secureSessionStore";
import { defaultBackgroundFixSink } from "../tasks/locationBatchFilter";

/**
 * Shared headless-safe runtime singletons used by BOTH the top-level TaskManager
 * background location callback and the foreground React Native App shell.
 */
export const mobileSessionManager = new MobileSessionManager(createExpoSecureStoreAdapter());
export const mobileBatteryAdapter = createExpoBatteryAdapter();
export const mobileLocationRunner = createExpoBackgroundLocationAdapter();

export const mobileBackgroundUploader = new BackgroundLocationUploader({
  sessionManager: mobileSessionManager,
  batteryAdapter: mobileBatteryAdapter,
  locationRunner: mobileLocationRunner,
});

// Wire top-level BackgroundFixSink -> BackgroundLocationUploader once at module init.
defaultBackgroundFixSink.subscribe((fixes) => {
  void mobileBackgroundUploader.ingestFixes(fixes);
});
