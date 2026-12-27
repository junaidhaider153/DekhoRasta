/**
 * Shared pure geospatial helpers (zero external runtime deps).
 * NOTE: Haversine computes DIRECT great-circle distance, NEVER road distance.
 */

const EARTH_RADIUS_M = 6_371_000;

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function classifyFreshness(
  ageSeconds: number
): "LIVE" | "WEAK_SIGNAL" | "STALE" {
  if (ageSeconds < 15) return "LIVE";
  if (ageSeconds <= 60) return "WEAK_SIGNAL";
  return "STALE";
}

/**
 * Connection age (now - receivedAt) and position age (now - capturedAt) are different things:
 * a heartbeat proves the phone is connected, NOT that the dot on the map is current.
 * Ages must be computed with the server-time offset.
 */
export function isPositionStale(
  positionAgeSeconds: number,
  staleAfterSeconds = 60
): boolean {
  return positionAgeSeconds > staleAfterSeconds;
}

export type AccuracyTier = "HIGH" | "DEGRADED" | "APPROXIMATE" | "REJECT";

/**
 * Classifies GPS horizontal accuracy per configs/geospatial.yaml:
 * - First fix (hasPreviousFix = false): <= 50m HIGH, <= 80m DEGRADED, <= 500m APPROXIMATE, > 500m REJECT.
 * - Subsequent fixes: <= 50m HIGH, <= 80m DEGRADED, > 80m REJECT (hold prior coordinates; still update heartbeat).
 */
export function classifyAccuracy(
  accuracyM: number,
  hasPreviousFix: boolean
): AccuracyTier {
  if (accuracyM <= 50) return "HIGH";
  if (accuracyM <= 80) return "DEGRADED";
  if (!hasPreviousFix && accuracyM <= 500) return "APPROXIMATE";
  return "REJECT";
}

export function googleMapsDeepLink(lat: number, lng: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(
    `${lat.toFixed(6)},${lng.toFixed(6)}`
  )}`;
}
