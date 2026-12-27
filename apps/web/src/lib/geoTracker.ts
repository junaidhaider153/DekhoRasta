import {
  ClientToServerEvents,
  classifyAccuracy,
  haversineMeters,
  type AccuracyTier,
  type ClientToServerEventMap,
} from "@rastalive/contracts";

// Thresholds aligned with configs/geospatial.yaml
export const HIGHWAY_MIN_SPEED_MPS = 4.2;
export const SLOW_MIN_SPEED_MPS = 0.6;
export const HIGHWAY_BROADCAST_INTERVAL_MS = 3_000;
export const SLOW_BROADCAST_INTERVAL_MS = 5_000;
export const STATIONARY_HEARTBEAT_INTERVAL_MS = 10_000;
export const REFRESH_FIX_AFTER_MS = 20_000;
export const STATIONARY_DISPLACEMENT_M = 10;
export const MICRO_JITTER_DISPLACEMENT_M = 3;
export const FIRST_FIX_MAX_ACCURACY_M = 500;
export const PRECISE_LOCATION_COARSE_THRESHOLD = 2;

const SEQUENCE_STORAGE_KEY = "rl:poc:last-sequence";

export type LocationUpdatePayload = Parameters<
  ClientToServerEventMap[typeof ClientToServerEvents.LOCATION_UPDATE]
>[0];

export type GeoTrackerLifecycleState =
  | "IDLE"
  | "STARTING"
  | "SHARING"
  | "PERMISSION_DENIED"
  | "UNAVAILABLE"
  | "ERROR";

export interface GeoTrackerStatus {
  state: GeoTrackerLifecycleState;
  wakeLockActive: boolean;
  hasValidFix: boolean;
  accuracyTier: AccuracyTier | null;
  lastAccuracyM: number | null;
  needsPreciseLocation: boolean;
  errorMessage: string | null;
  lastSequence: number;
}

export interface GeoCoordsLike {
  latitude: number;
  longitude: number;
  accuracy: number;
  speed: number | null;
  heading: number | null;
}

export interface GeoPositionLike {
  coords: GeoCoordsLike;
  timestamp: number;
}

export interface GeoPositionErrorLike {
  code: number;
  message: string;
}

export interface GeolocationLike {
  watchPosition(
    successCallback: (position: GeoPositionLike) => void,
    errorCallback?: (error: GeoPositionErrorLike) => void,
    options?: PositionOptions
  ): number;
  getCurrentPosition(
    successCallback: (position: GeoPositionLike) => void,
    errorCallback?: (error: GeoPositionErrorLike) => void,
    options?: PositionOptions
  ): void;
  clearWatch(watchId: number): void;
}

export interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
}

export interface WakeLockLike {
  request(type: "screen"): Promise<WakeLockSentinelLike>;
}

export interface DocumentVisibilityLike {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface GeoSocketLike {
  volatile: {
    emit(event: typeof ClientToServerEvents.LOCATION_UPDATE, payload: LocationUpdatePayload): void;
  };
  emit(event: typeof ClientToServerEvents.LOCATION_STOP): void;
}

export interface GeoTrackerOptions {
  socket: GeoSocketLike;
  getServerOffsetMs: () => number;
  onStatusChange?: (status: GeoTrackerStatus) => void;
  onLocalEmit?: (payload: LocationUpdatePayload) => void;
  onVisibilityResume?: () => void;
  storageKey?: string;
  initialMinSequence?: number;
  // Injectable platform handles for deterministic unit testing
  geolocation?: GeolocationLike | null;
  wakeLock?: WakeLockLike | null;
  document?: DocumentVisibilityLike | null;
  storage?: StorageLike | null;
  getBatteryPct?: () => Promise<number | null>;
  now?: () => number;
}

interface AcceptedFix {
  lat: number;
  lng: number;
  accuracyM: number;
  speedMps: number | null;
  headingDeg: number | null;
  capturedAtMs: number; // raw client timestamp ms
  capturedAtIso: string; // server-offset-corrected ISO timestamp (frozen across heartbeats)
}

interface RawFix {
  lat: number;
  lng: number;
  accuracyM: number;
  speedMps: number | null;
  headingDeg: number | null;
  capturedAtMs: number;
}

export function detectInAppWebview(userAgent: string): string | null {
  if (!userAgent) return null;
  if (/WhatsApp/i.test(userAgent)) return "WhatsApp";
  if (/Instagram/i.test(userAgent)) return "Instagram";
  if (/FBAN|FBAV|FB_IAB/i.test(userAgent)) return "Facebook";
  if (/Line\//i.test(userAgent)) return "LINE";
  if (/BytedanceWebview|TikTok/i.test(userAgent)) return "TikTok";
  if (/Twitter/i.test(userAgent)) return "X / Twitter";
  if (/;\s*wv\)/i.test(userAgent)) return "in-app browser";
  return null;
}

export function computeAdaptiveIntervalMs(
  speedMps: number | null,
  displacementM: number | null
): number {
  const effectiveSpeed = typeof speedMps === "number" && Number.isFinite(speedMps) ? speedMps : 0;
  if (effectiveSpeed > HIGHWAY_MIN_SPEED_MPS) {
    return HIGHWAY_BROADCAST_INTERVAL_MS;
  }
  if (effectiveSpeed >= SLOW_MIN_SPEED_MPS) {
    return SLOW_BROADCAST_INTERVAL_MS;
  }
  if (displacementM !== null && displacementM >= STATIONARY_DISPLACEMENT_M) {
    return SLOW_BROADCAST_INTERVAL_MS;
  }
  return STATIONARY_HEARTBEAT_INTERVAL_MS;
}

export function deriveSpeedMps(
  prev: { lat: number; lng: number; capturedAtMs: number },
  next: { lat: number; lng: number; capturedAtMs: number }
): { speedMps: number; displacementM: number } {
  const displacementM = haversineMeters(prev.lat, prev.lng, next.lat, next.lng);
  const dtSec = (next.capturedAtMs - prev.capturedAtMs) / 1000;
  if (!Number.isFinite(dtSec) || dtSec <= 0) {
    return { speedMps: 0, displacementM };
  }
  if (displacementM < MICRO_JITTER_DISPLACEMENT_M) {
    return { speedMps: 0, displacementM };
  }
  const rawSpeed = displacementM / dtSec;
  return {
    speedMps: Math.min(150, Number(rawSpeed.toFixed(2))),
    displacementM,
  };
}

function defaultGetStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function defaultGetGeolocation(): GeolocationLike | null {
  if (typeof navigator === "undefined" || !("geolocation" in navigator)) return null;
  return navigator.geolocation;
}

function defaultGetWakeLock(): WakeLockLike | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as Navigator & { wakeLock?: WakeLockLike };
  return nav.wakeLock ?? null;
}

function defaultGetDocument(): DocumentVisibilityLike | null {
  if (typeof document === "undefined") return null;
  return document;
}

async function defaultGetBatteryPct(): Promise<number | null> {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as Navigator & {
    getBattery?: () => Promise<{ level?: number }>;
  };
  if (typeof nav.getBattery !== "function") return null;
  try {
    const battery = await nav.getBattery();
    if (typeof battery?.level === "number" && Number.isFinite(battery.level)) {
      return Math.min(100, Math.max(0, Math.round(battery.level * 100)));
    }
    return null;
  } catch {
    return null;
  }
}

function safeReadSequence(storage: StorageLike | null, key: string): number {
  if (!storage) return 0;
  try {
    const raw = storage.getItem(key);
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function safeWriteSequence(storage: StorageLike | null, key: string, sequence: number): void {
  if (!storage) return;
  try {
    storage.setItem(key, String(sequence));
  } catch {
    // Private browsing or storage quota errors must never break GPS sharing.
  }
}

export class GeoTracker {
  private readonly socket: GeoSocketLike;
  private readonly getServerOffsetMs: () => number;
  private readonly onStatusChange?: (status: GeoTrackerStatus) => void;
  private readonly onLocalEmit?: (payload: LocationUpdatePayload) => void;
  private readonly onVisibilityResume?: () => void;
  private readonly storageKey: string;
  private readonly geolocation: GeolocationLike | null;
  private readonly wakeLock: WakeLockLike | null;
  private readonly doc: DocumentVisibilityLike | null;
  private readonly storage: StorageLike | null;
  private readonly getBatteryPct: () => Promise<number | null>;
  private readonly now: () => number;

  private running = false;
  private watchId: number | null = null;
  private cadenceTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeLockSentinel: WakeLockSentinelLike | null = null;

  private lastSequence: number;
  private lastGoodFix: AcceptedFix | null = null;
  private pendingRawFix: RawFix | null = null;
  private consecutiveCoarseFixes = 0;
  private cachedBatteryPct: number | null = null;
  private currentIntervalMs = STATIONARY_HEARTBEAT_INTERVAL_MS;

  private status: GeoTrackerStatus;

  constructor(options: GeoTrackerOptions) {
    this.socket = options.socket;
    this.getServerOffsetMs = options.getServerOffsetMs;
    this.onStatusChange = options.onStatusChange;
    this.onLocalEmit = options.onLocalEmit;
    this.onVisibilityResume = options.onVisibilityResume;
    this.storageKey = options.storageKey ?? SEQUENCE_STORAGE_KEY;
    this.geolocation =
      options.geolocation !== undefined ? options.geolocation : defaultGetGeolocation();
    this.wakeLock = options.wakeLock !== undefined ? options.wakeLock : defaultGetWakeLock();
    this.doc = options.document !== undefined ? options.document : defaultGetDocument();
    this.storage = options.storage !== undefined ? options.storage : defaultGetStorage();
    this.getBatteryPct = options.getBatteryPct ?? defaultGetBatteryPct;
    this.now = options.now ?? (() => Date.now());

    const persistedSeq = safeReadSequence(this.storage, this.storageKey);
    this.lastSequence = Math.max(persistedSeq, options.initialMinSequence ?? 0);

    this.status = {
      state: "IDLE",
      wakeLockActive: false,
      hasValidFix: false,
      accuracyTier: null,
      lastAccuracyM: null,
      needsPreciseLocation: false,
      errorMessage: null,
      lastSequence: this.lastSequence,
    };
  }

  public getStatus(): GeoTrackerStatus {
    return { ...this.status };
  }

  public isRunning(): boolean {
    return this.running;
  }

  public syncSequenceFloor(snapshotLastSequence: number): void {
    if (Number.isInteger(snapshotLastSequence) && snapshotLastSequence > this.lastSequence) {
      this.lastSequence = snapshotLastSequence;
      safeWriteSequence(this.storage, this.storageKey, this.lastSequence);
      this.patchStatus({ lastSequence: this.lastSequence });
    }
  }

  public start(): void {
    if (this.running) return;

    if (!this.geolocation) {
      this.patchStatus({
        state: "UNAVAILABLE",
        errorMessage: "Geolocation is not supported by this browser.",
      });
      return;
    }

    // Re-read storage in case another tab or prior cycle incremented sequence.
    const persisted = safeReadSequence(this.storage, this.storageKey);
    if (persisted > this.lastSequence) {
      this.lastSequence = persisted;
    }

    this.running = true;
    this.lastGoodFix = null;
    this.pendingRawFix = null;
    this.consecutiveCoarseFixes = 0;
    this.currentIntervalMs = STATIONARY_HEARTBEAT_INTERVAL_MS;

    this.patchStatus({
      state: "STARTING",
      hasValidFix: false,
      accuracyTier: null,
      lastAccuracyM: null,
      needsPreciseLocation: false,
      errorMessage: null,
      lastSequence: this.lastSequence,
    });

    void this.refreshBattery();
    void this.acquireWakeLock();
    this.attachVisibilityListener();
    this.resetSilenceTimer();

    try {
      this.watchId = this.geolocation.watchPosition(
        (pos) => this.handlePosition(pos),
        (err) => this.handlePositionError(err),
        {
          enableHighAccuracy: true,
          maximumAge: 0,
          timeout: 15_000,
        }
      );
    } catch {
      this.stop({ emitStop: false });
      this.patchStatus({
        state: "ERROR",
        errorMessage: "Unable to start browser geolocation watch.",
      });
    }
  }

  public stop(options?: { emitStop?: boolean }): void {
    const wasRunning = this.running;
    const shouldEmitStop = options?.emitStop ?? wasRunning;

    this.running = false;

    if (this.watchId !== null && this.geolocation) {
      try {
        this.geolocation.clearWatch(this.watchId);
      } catch {
        // Ignore clearWatch failures during teardown.
      }
      this.watchId = null;
    }

    if (this.cadenceTimer !== null) {
      clearTimeout(this.cadenceTimer);
      this.cadenceTimer = null;
    }

    if (this.silenceTimer !== null) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }

    this.detachVisibilityListener();
    void this.releaseWakeLock();

    this.lastGoodFix = null;
    this.pendingRawFix = null;
    this.consecutiveCoarseFixes = 0;

    if (shouldEmitStop) {
      this.socket.emit(ClientToServerEvents.LOCATION_STOP);
    }

    this.patchStatus({
      state: "IDLE",
      wakeLockActive: false,
      hasValidFix: false,
      accuracyTier: null,
      lastAccuracyM: null,
      needsPreciseLocation: false,
      errorMessage: null,
      lastSequence: this.lastSequence,
    });
  }

  private readonly handleVisibilityChange = (): void => {
    if (!this.running || !this.doc) return;
    if (this.doc.visibilityState === "visible") {
      void this.acquireWakeLock();
      this.onVisibilityResume?.();
      this.requestFreshPosition();
    } else {
      // OS automatically releases WakeLock on hide; reflect honestly in UI.
      this.wakeLockSentinel = null;
      this.patchStatus({ wakeLockActive: false });
    }
  };

  private attachVisibilityListener(): void {
    if (!this.doc) return;
    this.doc.addEventListener("visibilitychange", this.handleVisibilityChange);
  }

  private detachVisibilityListener(): void {
    if (!this.doc) return;
    this.doc.removeEventListener("visibilitychange", this.handleVisibilityChange);
  }

  private async acquireWakeLock(): Promise<void> {
    if (!this.running || !this.wakeLock) return;
    try {
      const sentinel = await this.wakeLock.request("screen");
      if (!this.running) {
        try {
          await sentinel.release();
        } catch {
          // Ignore release failure after stop.
        }
        return;
      }
      this.wakeLockSentinel = sentinel;
      this.patchStatus({ wakeLockActive: true });
    } catch {
      this.wakeLockSentinel = null;
      this.patchStatus({ wakeLockActive: false });
    }
  }

  private async releaseWakeLock(): Promise<void> {
    const sentinel = this.wakeLockSentinel;
    this.wakeLockSentinel = null;
    if (!sentinel) return;
    try {
      await sentinel.release();
    } catch {
      // Never let WakeLock release errors interrupt stop/cleanup.
    }
  }

  private async refreshBattery(): Promise<void> {
    this.cachedBatteryPct = await this.getBatteryPct();
  }

  private resetSilenceTimer(): void {
    if (this.silenceTimer !== null) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (!this.running) return;
    this.silenceTimer = setTimeout(() => {
      if (!this.running) return;
      this.requestFreshPosition();
      this.resetSilenceTimer();
    }, REFRESH_FIX_AFTER_MS);
  }

  private requestFreshPosition(): void {
    if (!this.running || !this.geolocation) return;
    try {
      this.geolocation.getCurrentPosition(
        (pos) => this.handlePosition(pos),
        () => {
          // Transient getCurrentPosition timeout/error: cadence timer continues sending heartbeats if a prior fix exists.
        },
        {
          enableHighAccuracy: true,
          maximumAge: 0,
          timeout: 10_000,
        }
      );
    } catch {
      // Ignore unexpected geolocation throws during refresh.
    }
  }

  private scheduleNextCadenceTick(): void {
    if (this.cadenceTimer !== null) {
      clearTimeout(this.cadenceTimer);
      this.cadenceTimer = null;
    }
    if (!this.running || !this.lastGoodFix) return;
    this.cadenceTimer = setTimeout(() => {
      this.cadenceTimer = null;
      if (!this.running) return;
      this.processCadenceTick();
    }, this.currentIntervalMs);
  }

  private normalizeRawFix(position: GeoPositionLike): RawFix | null {
    const { latitude, longitude, accuracy, speed, heading } = position.coords;
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      !Number.isFinite(accuracy) ||
      accuracy < 0
    ) {
      return null;
    }

    const rawSpeed =
      typeof speed === "number" && Number.isFinite(speed) && speed >= 0 ? speed : null;
    const rawHeading =
      typeof heading === "number" && Number.isFinite(heading) && heading >= 0 && heading <= 360
        ? heading
        : null;
    const capturedAtMs =
      typeof position.timestamp === "number" &&
      Number.isFinite(position.timestamp) &&
      position.timestamp > 0
        ? position.timestamp
        : this.now();

    return {
      lat: latitude,
      lng: longitude,
      accuracyM: accuracy,
      speedMps: rawSpeed,
      headingDeg: rawHeading,
      capturedAtMs,
    };
  }

  private handlePosition(position: GeoPositionLike): void {
    if (!this.running) return;

    this.resetSilenceTimer();

    const raw = this.normalizeRawFix(position);
    if (!raw) return;

    if (raw.accuracyM > FIRST_FIX_MAX_ACCURACY_M) {
      this.consecutiveCoarseFixes += 1;
    } else {
      this.consecutiveCoarseFixes = 0;
    }
    const needsPrecise = this.consecutiveCoarseFixes >= PRECISE_LOCATION_COARSE_THRESHOLD;

    // First valid fix: emit immediately (never send pre-fix heartbeats!).
    if (!this.lastGoodFix) {
      const tier = classifyAccuracy(raw.accuracyM, false);
      if (tier === "REJECT") {
        this.patchStatus({
          state: "STARTING",
          accuracyTier: tier,
          lastAccuracyM: raw.accuracyM,
          needsPreciseLocation: needsPrecise,
        });
        return;
      }

      const accepted: AcceptedFix = {
        lat: raw.lat,
        lng: raw.lng,
        accuracyM: raw.accuracyM,
        speedMps: raw.speedMps,
        headingDeg: raw.headingDeg,
        capturedAtMs: raw.capturedAtMs,
        capturedAtIso: new Date(raw.capturedAtMs + this.getServerOffsetMs()).toISOString(),
      };

      this.lastGoodFix = accepted;
      this.pendingRawFix = null;
      this.currentIntervalMs = computeAdaptiveIntervalMs(accepted.speedMps, null);

      this.emitPayload(accepted, false);
      this.patchStatus({
        state: "SHARING",
        hasValidFix: true,
        accuracyTier: tier,
        lastAccuracyM: accepted.accuracyM,
        needsPreciseLocation: false,
        errorMessage: null,
      });
      this.scheduleNextCadenceTick();
      return;
    }

    // Subsequent fixes are buffered for the timer-driven cadence tick.
    this.pendingRawFix = raw;
    if (needsPrecise !== this.status.needsPreciseLocation) {
      this.patchStatus({ needsPreciseLocation: needsPrecise });
    }
  }

  private processCadenceTick(): void {
    if (!this.running || !this.lastGoodFix) return;

    void this.refreshBattery();

    const raw = this.pendingRawFix;
    this.pendingRawFix = null;

    if (!raw) {
      // No watchPosition callback during this window -> stationary heartbeat preserving original capturedAt.
      this.currentIntervalMs = STATIONARY_HEARTBEAT_INTERVAL_MS;
      this.emitPayload(this.lastGoodFix, true);
      this.scheduleNextCadenceTick();
      return;
    }

    const tier = classifyAccuracy(raw.accuracyM, true);
    if (tier === "REJECT") {
      // > 80m after an established fix -> hold last good coords & original capturedAt, send heartbeatOnly.
      this.currentIntervalMs = STATIONARY_HEARTBEAT_INTERVAL_MS;
      this.emitPayload(this.lastGoodFix, true);
      this.patchStatus({
        accuracyTier: tier,
        lastAccuracyM: raw.accuracyM,
        needsPreciseLocation: this.consecutiveCoarseFixes >= PRECISE_LOCATION_COARSE_THRESHOLD,
      });
      this.scheduleNextCadenceTick();
      return;
    }

    // Accepted fresh fix (<= 80m): derive speed if browser returned null.
    let effectiveSpeedMps = raw.speedMps;
    let displacementM: number;
    if (effectiveSpeedMps === null) {
      const derived = deriveSpeedMps(this.lastGoodFix, raw);
      effectiveSpeedMps = derived.speedMps;
      displacementM = derived.displacementM;
    } else {
      displacementM = haversineMeters(this.lastGoodFix.lat, this.lastGoodFix.lng, raw.lat, raw.lng);
    }

    const accepted: AcceptedFix = {
      lat: raw.lat,
      lng: raw.lng,
      accuracyM: raw.accuracyM,
      speedMps: effectiveSpeedMps,
      headingDeg: raw.headingDeg,
      capturedAtMs: raw.capturedAtMs,
      capturedAtIso: new Date(raw.capturedAtMs + this.getServerOffsetMs()).toISOString(),
    };

    this.lastGoodFix = accepted;
    this.currentIntervalMs = computeAdaptiveIntervalMs(effectiveSpeedMps, displacementM);

    this.emitPayload(accepted, false);
    this.patchStatus({
      state: "SHARING",
      hasValidFix: true,
      accuracyTier: tier,
      lastAccuracyM: accepted.accuracyM,
      needsPreciseLocation: false,
      errorMessage: null,
    });
    this.scheduleNextCadenceTick();
  }

  private emitPayload(fix: AcceptedFix, heartbeatOnly: boolean): void {
    this.lastSequence += 1;
    safeWriteSequence(this.storage, this.storageKey, this.lastSequence);

    const payload: LocationUpdatePayload = {
      lat: fix.lat,
      lng: fix.lng,
      accuracyM: fix.accuracyM,
      speedMps: fix.speedMps,
      headingDeg: fix.headingDeg,
      batteryPct: this.cachedBatteryPct,
      capturedAt: fix.capturedAtIso,
      sequence: this.lastSequence,
      ...(heartbeatOnly ? { heartbeatOnly: true } : {}),
    };

    // ADR-022: Always volatile so offline updates are never buffered and replayed on reconnect.
    this.socket.volatile.emit(ClientToServerEvents.LOCATION_UPDATE, payload);
    this.onLocalEmit?.(payload);
    this.patchStatus({ lastSequence: this.lastSequence });
  }

  private handlePositionError(err: GeoPositionErrorLike): void {
    if (!this.running) return;
    // Standard GeolocationPositionError.PERMISSION_DENIED === 1
    if (err.code === 1) {
      this.stop({ emitStop: false });
      this.patchStatus({
        state: "PERMISSION_DENIED",
        errorMessage:
          "Location permission was denied. Enable Location access for this site in your browser settings and try again.",
      });
      return;
    }

    // POSITION_UNAVAILABLE (2) or TIMEOUT (3): keep watch alive, surface honest notice.
    this.patchStatus({
      errorMessage:
        err.code === 3
          ? "Waiting for a GPS lock (timed out). Move outdoors or check that Location is turned on."
          : "GPS signal is currently unavailable. Waiting for a fresh fix...",
    });
  }

  private patchStatus(patch: Partial<GeoTrackerStatus>): void {
    this.status = { ...this.status, ...patch };
    this.onStatusChange?.({ ...this.status });
  }
}
