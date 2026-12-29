import {
  LatLngSchema,
  classifyAccuracy,
  type AccuracyTier,
} from "@rastalive/contracts";

export const BACKGROUND_LOCATION_TASK_NAME = "RASTALIVE_BG_LOCATION" as const;

export interface RawExpoLocationCoords {
  latitude: number;
  longitude: number;
  accuracy?: number | null;
  speed?: number | null;
  heading?: number | null;
}

export interface RawExpoLocationSample {
  coords: RawExpoLocationCoords;
  timestamp: number;
}

export interface SanitizedBackgroundFix {
  lat: number;
  lng: number;
  accuracyM: number;
  speedMps: number | null;
  headingDeg: number | null;
  capturedAt: string;
  accuracyTier: AccuracyTier;
}

export interface BatchFilterResult {
  fixes: SanitizedBackgroundFix[];
  droppedCount: number;
}

export interface BackgroundTaskDiagnostics {
  receivedCount: number;
  droppedCount: number;
  lastUpdatedAtIso: string | null;
}

export type BackgroundFixListener = (fixes: readonly SanitizedBackgroundFix[]) => void;

const MAX_BUFFERED_FIXES = 25;

/**
 * Validates and sanitizes incoming OS background location batches against @rastalive/contracts.
 * Filters NaN/infinite/out-of-range coordinates and negative accuracy without ever logging raw lat/lng.
 */
export function sanitizeLocationBatch(
  rawSamples: readonly RawExpoLocationSample[],
  hasPriorFix: boolean
): BatchFilterResult {
  const fixes: SanitizedBackgroundFix[] = [];
  let droppedCount = 0;
  let seenValid = hasPriorFix;

  for (const sample of rawSamples) {
    if (!sample || !sample.coords) {
      droppedCount += 1;
      continue;
    }

    const { latitude, longitude, accuracy, speed, heading } = sample.coords;
    const latLngCheck = LatLngSchema.safeParse({ lat: latitude, lng: longitude });
    if (!latLngCheck.success) {
      droppedCount += 1;
      continue;
    }

    if (
      typeof accuracy !== "number" ||
      !Number.isFinite(accuracy) ||
      accuracy < 0 ||
      accuracy > 10_000
    ) {
      droppedCount += 1;
      continue;
    }

    if (
      typeof sample.timestamp !== "number" ||
      !Number.isFinite(sample.timestamp) ||
      sample.timestamp <= 0
    ) {
      droppedCount += 1;
      continue;
    }

    const capturedDate = new Date(sample.timestamp);
    if (Number.isNaN(capturedDate.getTime())) {
      droppedCount += 1;
      continue;
    }

    const speedMps =
      typeof speed === "number" && Number.isFinite(speed) && speed >= 0 && speed <= 150
        ? speed
        : null;
    const headingDeg =
      typeof heading === "number" && Number.isFinite(heading) && heading >= 0 && heading <= 360
        ? heading
        : null;

    const accuracyTier = classifyAccuracy(accuracy, seenValid);
    seenValid = true;

    fixes.push({
      lat: latLngCheck.data.lat,
      lng: latLngCheck.data.lng,
      accuracyM: accuracy,
      speedMps,
      headingDeg,
      capturedAt: capturedDate.toISOString(),
      accuracyTier,
    });
  }

  return { fixes, droppedCount };
}

/**
 * Injectable in-memory buffer + listener bridge between top-level TaskManager callback
 * and T2.2's API/Socket.IO sender. Keeps only a bounded latest window (never permanent history).
 */
export class BackgroundFixSink {
  private readonly listeners = new Set<BackgroundFixListener>();
  private readonly buffer: SanitizedBackgroundFix[] = [];
  private receivedCount = 0;
  private droppedCount = 0;
  private lastUpdatedAtIso: string | null = null;

  public subscribe(listener: BackgroundFixListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public ingestRawBatch(rawSamples: readonly RawExpoLocationSample[]): BatchFilterResult {
    const result = sanitizeLocationBatch(rawSamples, this.receivedCount > 0);
    this.droppedCount += result.droppedCount;

    if (result.fixes.length > 0) {
      this.receivedCount += result.fixes.length;
      this.lastUpdatedAtIso = result.fixes[result.fixes.length - 1]?.capturedAt ?? null;
      this.buffer.push(...result.fixes);
      if (this.buffer.length > MAX_BUFFERED_FIXES) {
        this.buffer.splice(0, this.buffer.length - MAX_BUFFERED_FIXES);
      }

      for (const listener of this.listeners) {
        listener(result.fixes);
      }
    }

    return result;
  }

  public drainBuffer(): SanitizedBackgroundFix[] {
    return this.buffer.splice(0, this.buffer.length);
  }

  /** Redacted operational counters only — zero raw lat/lng coordinates. */
  public getDiagnostics(): BackgroundTaskDiagnostics {
    return {
      receivedCount: this.receivedCount,
      droppedCount: this.droppedCount,
      lastUpdatedAtIso: this.lastUpdatedAtIso,
    };
  }

  public reset(): void {
    this.buffer.length = 0;
    this.receivedCount = 0;
    this.droppedCount = 0;
    this.lastUpdatedAtIso = null;
  }
}

export const defaultBackgroundFixSink = new BackgroundFixSink();
