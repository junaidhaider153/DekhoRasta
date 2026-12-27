import { describe, expect, it } from "vitest";
import {
  computeDualAges,
  formatDirectDistance,
  interpolateLatLng,
  parsePocKeyFromHash,
  shouldShowHeading,
} from "./pocMapHelpers";

describe("parsePocKeyFromHash", () => {
  it("extracts k from a valid URL hash fragment", () => {
    expect(parsePocKeyFromHash("#k=abc123secret")).toBe("abc123secret");
    expect(parsePocKeyFromHash("#foo=1&k=token-99&bar=2")).toBe("token-99");
    expect(parsePocKeyFromHash("#k=trimmed%20key")).toBe("trimmed key");
  });

  it("returns null for empty, missing, or query-only strings", () => {
    expect(parsePocKeyFromHash("")).toBeNull();
    expect(parsePocKeyFromHash("#")).toBeNull();
    expect(parsePocKeyFromHash("#k=")).toBeNull();
    expect(parsePocKeyFromHash("#k=%20%20")).toBeNull();
    expect(parsePocKeyFromHash("#other=abc")).toBeNull();
    expect(parsePocKeyFromHash("?k=should-never-read-query")).toBeNull();
  });
});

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
    // Client clock is 120s AHEAD of server clock: serverOffset = serverTime - clientNow = -120_000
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
