import {
  classifyFreshness,
  haversineMeters,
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

export interface DualAgeBadgeView {
  tone: "live" | "warn" | "stale";
  primaryLabel: string;
  secondaryLabel: string | null;
}

function formatPausedDuration(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

/**
 * Formats human-friendly dual-age status (receivedAt vs capturedAt) with calm plain language
 * (`Live`, `Weak GPS`, `Paused 1m ago`, `Offline`) instead of competing technical badges.
 */
export function formatDualAgeBadge(ages: DualAgeStatus): DualAgeBadgeView {
  if (ages.positionStale) {
    return {
      tone: ages.freshness === "LIVE" ? "warn" : "stale",
      primaryLabel: `Paused ${formatPausedDuration(ages.positionAgeSec)}`,
      secondaryLabel: null,
    };
  }

  if (ages.freshness === "LIVE") {
    return {
      tone: "live",
      primaryLabel: "Live",
      secondaryLabel: null,
    };
  }

  if (ages.freshness === "WEAK_SIGNAL") {
    return {
      tone: "warn",
      primaryLabel: "Weak GPS",
      secondaryLabel: null,
    };
  }

  return {
    tone: "stale",
    primaryLabel: "Offline",
    secondaryLabel: null,
  };
}

export interface CarDistanceCallout {
  hasDistance: boolean;
  distanceText: string;
  meters: number | null;
}

/**
 * Formats the map callout distance between a tapped car and the reference participant
 * (defaulting to the local device when it has a GPS fix).
 */
export function formatCarDistanceCallout(params: {
  targetLocation: LatLngPoint | null;
  referenceLocation: LatLngPoint | null;
  referenceLabel: string;
  isReferenceSelf: boolean;
  isTargetSelf: boolean;
}): CarDistanceCallout {
  if (params.isTargetSelf) {
    return {
      hasDistance: false,
      distanceText: params.targetLocation
        ? "Your live location (distance reference)"
        : "Share your location to measure distance",
      meters: null,
    };
  }

  if (!params.referenceLocation) {
    return {
      hasDistance: false,
      distanceText: "Share your location to measure distance",
      meters: null,
    };
  }

  if (!params.targetLocation) {
    return {
      hasDistance: false,
      distanceText: "Waiting for this car's GPS fix",
      meters: null,
    };
  }

  const meters = haversineMeters(
    params.referenceLocation.lat,
    params.referenceLocation.lng,
    params.targetLocation.lat,
    params.targetLocation.lng
  );
  const formatted = formatDirectDistance(meters);
  return {
    hasDistance: true,
    distanceText: params.isReferenceSelf
      ? `${formatted} from you`
      : `${formatted} from ${params.referenceLabel}`,
    meters,
  };
}
