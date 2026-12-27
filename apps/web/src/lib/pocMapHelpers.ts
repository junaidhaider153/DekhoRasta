import {
  classifyFreshness,
  isPositionStale,
  type FreshnessState,
} from "@rastalive/contracts";

export const HEADING_MIN_SPEED_MPS = 1.5;

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export interface DualAgeStatus {
  connectionAgeSec: number;
  positionAgeSec: number;
  freshness: Extract<FreshnessState, "LIVE" | "WEAK_SIGNAL" | "STALE">;
  positionStale: boolean;
}

/**
 * Extracts `#k=<POC_KEY>` strictly from a URL hash fragment.
 * Never reads query parameters.
 */
export function parsePocKeyFromHash(hash: string): string | null {
  if (!hash || !hash.startsWith("#")) {
    return null;
  }
  const params = new URLSearchParams(hash.slice(1));
  const raw = params.get("k");
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Suppresses noisy GPS heading arrows below 1.5 m/s (configs/geospatial.yaml).
 */
export function shouldShowHeading(
  speedMps: number | null | undefined,
  headingDeg: number | null | undefined
): boolean {
  if (typeof speedMps !== "number" || !Number.isFinite(speedMps)) {
    return false;
  }
  if (typeof headingDeg !== "number" || !Number.isFinite(headingDeg)) {
    return false;
  }
  return speedMps >= HEADING_MIN_SPEED_MPS;
}

/**
 * Linearly interpolates between two coordinates with progress strictly clamped to [0, 1].
 */
export function interpolateLatLng(
  from: LatLngPoint,
  to: LatLngPoint,
  progress: number
): LatLngPoint {
  const t = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 1;
  return {
    lat: from.lat + (to.lat - from.lat) * t,
    lng: from.lng + (to.lng - from.lng) * t,
  };
}

/**
 * Computes connection age (receivedAt) and position age (capturedAt) separately (ADR-021),
 * applying serverOffsetMs (= serverTime - Date.now()) so client clock skew cannot cause
 * false LIVE or false STALE badges.
 */
export function computeDualAges(
  timestamps: { capturedAt: string; receivedAt: string },
  nowMs: number,
  serverOffsetMs: number
): DualAgeStatus {
  const adjustedNowMs = nowMs + serverOffsetMs;
  const receivedMs = Date.parse(timestamps.receivedAt);
  const capturedMs = Date.parse(timestamps.capturedAt);

  const connectionAgeSec = Number.isFinite(receivedMs)
    ? Math.max(0, (adjustedNowMs - receivedMs) / 1000)
    : Number.POSITIVE_INFINITY;

  const positionAgeSec = Number.isFinite(capturedMs)
    ? Math.max(0, (adjustedNowMs - capturedMs) / 1000)
    : Number.POSITIVE_INFINITY;

  return {
    connectionAgeSec,
    positionAgeSec,
    freshness: classifyFreshness(connectionAgeSec),
    positionStale: isPositionStale(positionAgeSec),
  };
}

/**
 * Formats Haversine great-circle distance with explicit "Direct distance" wording (ADR-010).
 */
export function formatDirectDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) {
    return "—";
  }
  if (meters < 1000) {
    return `${Math.round(meters)} m direct`;
  }
  return `${(meters / 1000).toFixed(1)} km direct`;
}
