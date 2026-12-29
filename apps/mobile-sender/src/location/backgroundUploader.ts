import { haversineMeters } from "@rastalive/contracts";
import { MobileApiError, postLocationUpdate } from "../api/mobileApiClient";
import type { MobileSessionManager } from "../session/secureSessionStore";
import type { SanitizedBackgroundFix } from "../tasks/locationBatchFilter";
import {
  stopBackgroundLocationUpdates,
  type BackgroundLocationRunnerAdapter,
} from "./backgroundTrackingOptions";
import { readSafeBatteryPct, type BatteryReaderAdapter } from "./batteryTelemetry";

const HIGHWAY_MIN_SPEED_MPS = 4.2;
const SLOW_MIN_SPEED_MPS = 0.6;
const STATIONARY_DISPLACEMENT_M = 10;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_RETRY_AGE_MS = 60_000;

export function computeAdaptiveIntervalMs(speedMps: number | null): number {
  if (typeof speedMps === "number" && Number.isFinite(speedMps)) {
    if (speedMps > HIGHWAY_MIN_SPEED_MPS) return 3_000;
    if (speedMps >= SLOW_MIN_SPEED_MPS) return 5_000;
  }
  return 10_000;
}

export interface UploaderStatusSnapshot {
  uploadCount: number;
  lastUploadedAtIso: string | null;
  lastBatteryPct: number | null;
  lastSequence: number;
  pendingRetry: boolean;
  lastErrorMessage: string | null;
}

export type TerminalStopHandler = (reasonCode: string, message: string) => void;
export type UploaderStatusListener = (status: UploaderStatusSnapshot) => void;

export interface BackgroundLocationUploaderDeps {
  sessionManager: MobileSessionManager;
  batteryAdapter: BatteryReaderAdapter;
  locationRunner: BackgroundLocationRunnerAdapter;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Headless-capable background HTTP location uploader with:
 * - Adaptive cadence (3s highway / 5s slow / 10s stationary heartbeat)
 * - Strictly monotonic sequence persisted in expo-secure-store
 * - Single-slot freshest-fix coalescing (bounded retries, zero unbounded offline queue)
 * - Automatic background-task teardown + encrypted session wipe on 401/403/410
 * - Zero raw lat/lng or token logging
 */
export class BackgroundLocationUploader {
  private readonly sessionManager: MobileSessionManager;
  private readonly batteryAdapter: BatteryReaderAdapter;
  private readonly locationRunner: BackgroundLocationRunnerAdapter;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private readonly statusListeners = new Set<UploaderStatusListener>();
  private readonly terminalListeners = new Set<TerminalStopHandler>();

  private inFlight = false;
  private pendingFix: SanitizedBackgroundFix | null = null;
  private pendingRetryCount = 0;
  private lastGoodFix: SanitizedBackgroundFix | null = null;
  private lastUploadMs = 0;
  private lastSequence = 0;
  private uploadCount = 0;
  private lastUploadedAtIso: string | null = null;
  private lastBatteryPct: number | null = null;
  private lastErrorMessage: string | null = null;

  constructor(deps: BackgroundLocationUploaderDeps) {
    this.sessionManager = deps.sessionManager;
    this.batteryAdapter = deps.batteryAdapter;
    this.locationRunner = deps.locationRunner;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => Date.now());
  }

  public subscribeStatus(listener: UploaderStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  public onTerminalStop(listener: TerminalStopHandler): () => void {
    this.terminalListeners.add(listener);
    return () => this.terminalListeners.delete(listener);
  }

  public getStatus(): UploaderStatusSnapshot {
    return {
      uploadCount: this.uploadCount,
      lastUploadedAtIso: this.lastUploadedAtIso,
      lastBatteryPct: this.lastBatteryPct,
      lastSequence: this.lastSequence,
      pendingRetry: this.pendingFix !== null && this.pendingRetryCount > 0,
      lastErrorMessage: this.lastErrorMessage,
    };
  }

  public getLastGoodCoords(): { lat: number; lng: number } | null {
    if (!this.lastGoodFix) return null;
    return { lat: this.lastGoodFix.lat, lng: this.lastGoodFix.lng };
  }

  public reset(): void {
    this.pendingFix = null;
    this.pendingRetryCount = 0;
    this.lastGoodFix = null;
    this.lastUploadMs = 0;
    this.lastSequence = 0;
    this.uploadCount = 0;
    this.lastUploadedAtIso = null;
    this.lastBatteryPct = null;
    this.lastErrorMessage = null;
    this.emitStatus();
  }

  private emitStatus(): void {
    const snap = this.getStatus();
    for (const listener of this.statusListeners) {
      listener(snap);
    }
  }

  private notifyTerminal(code: string, message: string): void {
    for (const listener of this.terminalListeners) {
      listener(code, message);
    }
  }

  /**
   * Ingests a batch of sanitized fixes, coalescing to the freshest fix and uploading
   * immediately when adaptive cadence allows.
   */
  public async ingestFixes(fixes: readonly SanitizedBackgroundFix[]): Promise<boolean> {
    if (fixes.length === 0) return false;
    const freshest = fixes[fixes.length - 1];
    if (!freshest) return false;

    // Single-slot coalescing: fresher fix always supersedes any earlier queued/retried fix.
    this.pendingFix = freshest;
    this.pendingRetryCount = 0;

    if (this.inFlight) {
      return false;
    }

    return this.flushPending();
  }

  /**
   * Retries a single pending fix if one exists and has not exceeded retry limits or staleness.
   */
  public async retryPending(): Promise<boolean> {
    if (this.inFlight || !this.pendingFix) return false;
    return this.flushPending({ forceCadence: true });
  }

  private async flushPending(options: { forceCadence?: boolean } = {}): Promise<boolean> {
    const candidate = this.pendingFix;
    if (!candidate) return false;

    const nowMs = this.now();
    const capturedMs = Date.parse(candidate.capturedAt);
    if (
      this.pendingRetryCount >= MAX_RETRY_ATTEMPTS ||
      (Number.isFinite(capturedMs) && nowMs - capturedMs > MAX_RETRY_AGE_MS)
    ) {
      // Drop stale retry cleanly rather than replaying old GPS coordinates (ADR-021).
      this.pendingFix = null;
      this.pendingRetryCount = 0;
      this.emitStatus();
      return false;
    }

    const cadenceMs = computeAdaptiveIntervalMs(candidate.speedMps);
    if (
      !options.forceCadence &&
      this.lastUploadMs > 0 &&
      nowMs - this.lastUploadMs < cadenceMs
    ) {
      return false;
    }

    const session = await this.sessionManager.loadSession(nowMs);
    if (!session) {
      // No active session: ensure OS background service is stopped so battery is never wasted.
      this.pendingFix = null;
      this.pendingRetryCount = 0;
      await stopBackgroundLocationUpdates(this.locationRunner).catch(() => undefined);
      this.emitStatus();
      return false;
    }

    this.inFlight = true;
    this.pendingFix = null;

    try {
      const batteryPct = await readSafeBatteryPct(this.batteryAdapter);
      this.lastBatteryPct = batteryPct;

      // Determine stationary heartbeat vs fresh movement fix (ADR-021).
      let payloadLat = candidate.lat;
      let payloadLng = candidate.lng;
      let payloadAccuracyM = candidate.accuracyM;
      let payloadCapturedAt = candidate.capturedAt;
      let payloadSpeedMps = candidate.speedMps;
      let payloadHeadingDeg = candidate.headingDeg;
      let heartbeatOnly = false;

      if (this.lastGoodFix) {
        const displacementM = haversineMeters(
          this.lastGoodFix.lat,
          this.lastGoodFix.lng,
          candidate.lat,
          candidate.lng
        );
        if (candidate.accuracyTier === "REJECT" || displacementM < STATIONARY_DISPLACEMENT_M) {
          heartbeatOnly = true;
          payloadLat = this.lastGoodFix.lat;
          payloadLng = this.lastGoodFix.lng;
          payloadAccuracyM = this.lastGoodFix.accuracyM;
          payloadCapturedAt = this.lastGoodFix.capturedAt;
          payloadSpeedMps = 0;
          payloadHeadingDeg = null;
        }
      } else if (candidate.accuracyTier === "REJECT") {
        // Initial fix > 500m cannot be accepted and pre-fix heartbeats are forbidden.
        this.lastErrorMessage = "Waiting for a more precise initial GPS fix (<= 500m).";
        this.emitStatus();
        return false;
      }

      const nextSequence = Math.max(this.lastSequence, session.lastSequence) + 1;
      this.lastSequence = nextSequence;
      await this.sessionManager.updateSequence(nextSequence);

      await postLocationUpdate(
        session.apiBaseUrl,
        session.roomId,
        session.sessionToken,
        {
          lat: payloadLat,
          lng: payloadLng,
          accuracyM: payloadAccuracyM,
          speedMps: payloadSpeedMps,
          headingDeg: payloadHeadingDeg,
          batteryPct,
          capturedAt: payloadCapturedAt,
          sequence: nextSequence,
          heartbeatOnly,
        },
        this.fetchImpl
      );

      if (!heartbeatOnly) {
        this.lastGoodFix = candidate;
      }

      this.uploadCount += 1;
      this.lastUploadMs = nowMs;
      this.lastUploadedAtIso = new Date(nowMs).toISOString();
      this.lastErrorMessage = null;
      this.pendingRetryCount = 0;
      this.emitStatus();
      return true;
    } catch (err: unknown) {
      if (err instanceof MobileApiError && err.isTerminal) {
        // Terminal 401/403/410: immediately stop background task and wipe encrypted session.
        this.pendingFix = null;
        this.pendingRetryCount = 0;
        this.lastErrorMessage = err.message;
        await stopBackgroundLocationUpdates(this.locationRunner).catch(() => undefined);
        await this.sessionManager.wipeSession();
        this.emitStatus();
        this.notifyTerminal(err.code, err.message);
        return false;
      }

      // Transient network/5xx/429 failure: keep ONLY the latest fix for bounded retry.
      if (!this.pendingFix && this.pendingRetryCount + 1 < MAX_RETRY_ATTEMPTS) {
        this.pendingFix = candidate;
        this.pendingRetryCount += 1;
      } else if (!this.pendingFix) {
        this.pendingRetryCount = 0;
      }
      this.lastErrorMessage =
        err instanceof MobileApiError
          ? err.message
          : "Location upload paused due to network error.";
      this.emitStatus();
      return false;
    } finally {
      this.inFlight = false;
    }
  }
}
