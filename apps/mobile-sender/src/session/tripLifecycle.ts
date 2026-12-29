import {
  MobileApiError,
  deleteLocation,
  endTrip,
  leaveTrip,
} from "../api/mobileApiClient";
import {
  stopBackgroundLocationUpdates,
  type BackgroundLocationRunnerAdapter,
} from "../location/backgroundTrackingOptions";
import type { MobileSessionManager, MobileTripSession } from "./secureSessionStore";

export interface TripLifecycleDeps {
  sessionManager: MobileSessionManager;
  locationRunner: BackgroundLocationRunnerAdapter;
  disconnectSocket: () => void;
  fetchImpl?: typeof fetch;
}

export type LifecycleActionOutcome =
  | { ok: true; status: "KILLED" | "COMPLETED" | "LEFT" | "STOPPED" }
  | { ok: false; retryable: boolean; errorMessage: string; sessionWiped: boolean };

/**
 * Terminates local background tracking, Socket.IO, and encrypted session storage cleanly.
 * Called on confirmed Kill/Complete/Leave OR terminal 401/403/410 server signals.
 */
export async function teardownLocalTripSession(deps: TripLifecycleDeps): Promise<void> {
  deps.disconnectSocket();
  await stopBackgroundLocationUpdates(deps.locationRunner).catch(() => undefined);
  await deps.sessionManager.wipeSession();
}

/**
 * Stops active GPS sharing cleanly: stops OS background task and calls DELETE /trips/:id/location.
 */
export async function stopActiveSharing(
  session: MobileTripSession,
  deps: TripLifecycleDeps
): Promise<LifecycleActionOutcome> {
  await stopBackgroundLocationUpdates(deps.locationRunner).catch(() => undefined);
  try {
    await deleteLocation(
      session.apiBaseUrl,
      session.roomId,
      session.sessionToken,
      deps.fetchImpl
    );
    return { ok: true, status: "STOPPED" };
  } catch (err: unknown) {
    if (err instanceof MobileApiError && err.isTerminal) {
      await teardownLocalTripSession(deps);
      return {
        ok: false,
        retryable: false,
        errorMessage: err.message,
        sessionWiped: true,
      };
    }
    return {
      ok: false,
      retryable: true,
      errorMessage:
        err instanceof MobileApiError
          ? err.message
          : "Background GPS stopped locally, but server clear failed. Retry when online.",
      sessionWiped: false,
    };
  }
}

/**
 * Executes Creator End/Kill Room with offline safety:
 * NEVER wipes expo-secure-store on a network/transient error so the creator retains Kill control.
 */
export async function executeEndOrKillTrip(
  session: MobileTripSession,
  action: "COMPLETE" | "KILL",
  deps: TripLifecycleDeps
): Promise<LifecycleActionOutcome> {
  try {
    const res = await endTrip(
      session.apiBaseUrl,
      session.roomId,
      session.sessionToken,
      action,
      deps.fetchImpl
    );
    await teardownLocalTripSession(deps);
    return { ok: true, status: res.status };
  } catch (err: unknown) {
    if (err instanceof MobileApiError && err.code === "TRIP_ENDED") {
      await teardownLocalTripSession(deps);
      return { ok: true, status: action === "KILL" ? "KILLED" : "COMPLETED" };
    }
    if (err instanceof MobileApiError && err.isTerminal) {
      await teardownLocalTripSession(deps);
      return {
        ok: false,
        retryable: false,
        errorMessage: err.message,
        sessionWiped: true,
      };
    }
    // Offline / transient error -> preserve encrypted session intact for retry!
    return {
      ok: false,
      retryable: true,
      errorMessage:
        err instanceof MobileApiError
          ? err.message
          : "Could not reach server to end trip. Your session is preserved — please retry when online.",
      sessionWiped: false,
    };
  }
}

/**
 * Executes non-creator Leave Trip with offline safety:
 * NEVER wipes expo-secure-store on a network/transient error.
 */
export async function executeLeaveTrip(
  session: MobileTripSession,
  deps: TripLifecycleDeps
): Promise<LifecycleActionOutcome> {
  try {
    await leaveTrip(
      session.apiBaseUrl,
      session.roomId,
      session.participantId,
      session.sessionToken,
      deps.fetchImpl
    );
    await teardownLocalTripSession(deps);
    return { ok: true, status: "LEFT" };
  } catch (err: unknown) {
    if (err instanceof MobileApiError && err.isTerminal) {
      await teardownLocalTripSession(deps);
      return {
        ok: false,
        retryable: false,
        errorMessage: err.message,
        sessionWiped: true,
      };
    }
    return {
      ok: false,
      retryable: true,
      errorMessage:
        err instanceof MobileApiError
          ? err.message
          : "Could not reach server to leave trip. Your session is preserved — please retry when online.",
      sessionWiped: false,
    };
  }
}
