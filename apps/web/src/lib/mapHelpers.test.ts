import { describe, expect, it } from "vitest";
import {
  computeDualAges,
  formatCarDistanceCallout,
  formatDirectDistance,
  formatDualAgeBadge,
  interpolateLatLng,
  shouldShowHeading,
} from "./mapHelpers";

describe("shouldShowHeading", () => {
  it("suppresses heading arrows below 1.5 m/s or when speed/heading is null or non-finite", () => {
    expect(shouldShowHeading(0, 90)).toBe(false);
    expect(shouldShowHeading(1.49, 90)).toBe(false);
    expect(shouldShowHeading(null, 90)).toBe(false);
    expect(shouldShowHeading(undefined, 90)).toBe(false);
    expect(shouldShowHeading(10, null)).toBe(false);
    expect(shouldShowHeading(10, undefined)).toBe(false);
    expect(shouldShowHeading(Number.NaN, 90)).toBe(false);
    expect(shouldShowHeading(5, Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("enables heading arrows at or above 1.5 m/s with finite heading", () => {
    expect(shouldShowHeading(1.5, 0)).toBe(true);
    expect(shouldShowHeading(14.2, 275.5)).toBe(true);
  });
});

describe("interpolateLatLng", () => {
  const from = { lat: 31.4, lng: 73.1 };
  const to = { lat: 31.6, lng: 73.5 };

  it("interpolates linearly within [0, 1]", () => {
    const mid = interpolateLatLng(from, to, 0.5);
    expect(mid.lat).toBeCloseTo(31.5, 6);
    expect(mid.lng).toBeCloseTo(73.3, 6);
  });

  it("clamps negative, >1, and non-finite progress values without overshooting", () => {
    expect(interpolateLatLng(from, to, -0.5)).toEqual(from);
    expect(interpolateLatLng(from, to, 0)).toEqual(from);
    expect(interpolateLatLng(from, to, 1)).toEqual(to);
    expect(interpolateLatLng(from, to, 2.5)).toEqual(to);
    expect(interpolateLatLng(from, to, Number.NaN)).toEqual(to);
    expect(interpolateLatLng(from, to, Number.POSITIVE_INFINITY)).toEqual(to);
  });
});

describe("computeDualAges (ADR-021 receivedAt vs capturedAt with serverOffset)", () => {
  const baseServerNow = Date.parse("2026-12-28T10:00:00.000Z");

  it("separates LIVE connection from stale GPS position (heartbeat-only frozen GPS)", () => {
    const result = computeDualAges(
      {
        receivedAt: new Date(baseServerNow - 4_000).toISOString(),
        capturedAt: new Date(baseServerNow - 75_000).toISOString(),
      },
      baseServerNow,
      0
    );

    expect(result.freshness).toBe("LIVE");
    expect(result.connectionAgeSec).toBeCloseTo(4, 3);
    expect(result.positionStale).toBe(true);
    expect(result.positionAgeSec).toBeCloseTo(75, 3);
  });

  it("classifies WEAK_SIGNAL (15-60s) and STALE (>60s) connection freshness", () => {
    const weak = computeDualAges(
      {
        receivedAt: new Date(baseServerNow - 30_000).toISOString(),
        capturedAt: new Date(baseServerNow - 30_000).toISOString(),
      },
      baseServerNow,
      0
    );
    expect(weak.freshness).toBe("WEAK_SIGNAL");
    expect(weak.positionStale).toBe(false);

    const stale = computeDualAges(
      {
        receivedAt: new Date(baseServerNow - 90_000).toISOString(),
        capturedAt: new Date(baseServerNow - 90_000).toISOString(),
      },
      baseServerNow,
      0
    );
    expect(stale.freshness).toBe("STALE");
    expect(stale.positionStale).toBe(true);
  });

  it("applies serverOffset so a 2-minute client clock skew does not cause false stale badges", () => {
    const clientNowMs = baseServerNow + 120_000;
    const serverOffsetMs = baseServerNow - clientNowMs;

    const result = computeDualAges(
      {
        receivedAt: new Date(baseServerNow - 3_000).toISOString(),
        capturedAt: new Date(baseServerNow - 5_000).toISOString(),
      },
      clientNowMs,
      serverOffsetMs
    );

    expect(result.freshness).toBe("LIVE");
    expect(result.connectionAgeSec).toBeCloseTo(3, 3);
    expect(result.positionStale).toBe(false);
    expect(result.positionAgeSec).toBeCloseTo(5, 3);
  });
});

describe("formatDirectDistance", () => {
  it("always labels distances explicitly as direct", () => {
    expect(formatDirectDistance(420)).toBe("420 m direct");
    expect(formatDirectDistance(2450)).toBe("2.5 km direct");
    expect(formatDirectDistance(-1)).toBe("—");
  });
});

describe("formatDualAgeBadge (calm plain-language dual-age copy)", () => {
  it("renders Live, Weak GPS, Paused Xm ago, and Offline without technical jargon", () => {
    expect(
      formatDualAgeBadge({
        connectionAgeSec: 4.2,
        positionAgeSec: 4.2,
        freshness: "LIVE",
        positionStale: false,
      })
    ).toEqual({
      tone: "live",
      primaryLabel: "Live",
      secondaryLabel: null,
    });

    expect(
      formatDualAgeBadge({
        connectionAgeSec: 25,
        positionAgeSec: 25,
        freshness: "WEAK_SIGNAL",
        positionStale: false,
      })
    ).toEqual({
      tone: "warn",
      primaryLabel: "Weak GPS",
      secondaryLabel: null,
    });

    expect(
      formatDualAgeBadge({
        connectionAgeSec: 9,
        positionAgeSec: 74,
        freshness: "LIVE",
        positionStale: true,
      })
    ).toEqual({
      tone: "warn",
      primaryLabel: "Paused 1m ago",
      secondaryLabel: null,
    });

    expect(
      formatDualAgeBadge({
        connectionAgeSec: 80,
        positionAgeSec: 40,
        freshness: "STALE",
        positionStale: false,
      })
    ).toEqual({
      tone: "stale",
      primaryLabel: "Offline",
      secondaryLabel: null,
    });
  });
});

describe("formatCarDistanceCallout (default-to-self reference & missing-GPS guidance)", () => {
  const lahoreA = { lat: 31.5204, lng: 74.3587 };
  const lahoreB = { lat: 31.5294, lng: 74.3587 }; // ~1.0 km north

  it("formats direct distance from self when local user has a valid GPS fix", () => {
    const callout = formatCarDistanceCallout({
      targetLocation: lahoreB,
      referenceLocation: lahoreA,
      referenceLabel: "Creator Car",
      isReferenceSelf: true,
      isTargetSelf: false,
    });
    expect(callout.hasDistance).toBe(true);
    expect(callout.distanceText).toBe("1.0 km direct from you");
    expect(callout.meters).toBeGreaterThan(950);
    expect(callout.meters).toBeLessThan(1050);
  });

  it("formats direct distance from a named reference when reference is another car", () => {
    const nearby = { lat: 31.5244, lng: 74.3587 }; // ~445 m north
    const callout = formatCarDistanceCallout({
      targetLocation: nearby,
      referenceLocation: lahoreA,
      referenceLabel: "Lead Car",
      isReferenceSelf: false,
      isTargetSelf: false,
    });
    expect(callout.hasDistance).toBe(true);
    expect(callout.distanceText).toMatch(/^\d+ m direct from Lead Car$/);
  });

  it("guides the user to share location when the local device has no GPS fix yet", () => {
    const callout = formatCarDistanceCallout({
      targetLocation: lahoreB,
      referenceLocation: null,
      referenceLabel: "You",
      isReferenceSelf: true,
      isTargetSelf: false,
    });
    expect(callout.hasDistance).toBe(false);
    expect(callout.distanceText).toBe("Share your location to measure distance");
    expect(callout.meters).toBeNull();
  });

  it("handles tapping self cleanly with or without a GPS fix", () => {
    expect(
      formatCarDistanceCallout({
        targetLocation: lahoreA,
        referenceLocation: lahoreA,
        referenceLabel: "You",
        isReferenceSelf: true,
        isTargetSelf: true,
      }).distanceText
    ).toBe("Your live location (distance reference)");

    expect(
      formatCarDistanceCallout({
        targetLocation: null,
        referenceLocation: null,
        referenceLabel: "You",
        isReferenceSelf: true,
        isTargetSelf: true,
      }).distanceText
    ).toBe("Share your location to measure distance");
  });
});
