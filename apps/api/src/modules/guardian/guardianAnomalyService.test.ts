import {
  AcknowledgeSafetyAlertBodySchema,
  RouteGeoJsonLineStringSchema,
  SetTripRouteBodySchema,
} from "@rastalive/contracts";
import { describe, expect, it } from "vitest";
import { loadGeospatialConfig } from "../../config";
import {
  evaluateOffRouteState,
  evaluateUnplannedStopState,
  formatGuardianAdvisoryMessage,
} from "./guardianAnomalyService";

describe("Guardian anomaly unit tests (T2.4)", () => {
  describe("configs/geospatial.yaml guardian_anomalies_phase_2 parsing", () => {
    it("loads and validates all guardian anomaly thresholds directly from geospatial.yaml", () => {
      const geo = loadGeospatialConfig();
      expect(geo.guardian_anomalies_phase_2).toEqual({
        off_route_distance_m: 500,
        off_route_persist_sec: 45,
        unplanned_stop_radius_m: 40,
        unplanned_stop_persist_sec: 300,
        unplanned_stop_min_dest_distance_m: 300,
        low_battery_pct: 12,
        signal_lost_sec: 90,
      });
    });
  });

  describe("RouteGeoJsonLineStringSchema & alert ack contract validation", () => {
    it("accepts valid GeoJSON LineString within WGS84 bounds and nullable clearing", () => {
      const valid = SetTripRouteBodySchema.parse({
        routeGeojson: {
          type: "LineString",
          coordinates: [
            [74.301, 31.501],
            [74.355, 31.522],
            [74.412, 31.548],
          ],
        },
      });
      expect(valid.routeGeojson?.coordinates).toHaveLength(3);

      const cleared = SetTripRouteBodySchema.parse({ routeGeojson: null });
      expect(cleared.routeGeojson).toBeNull();
    });

    it("rejects < 2 vertices, > 500 vertices, out-of-range WGS84 bounds, and non-LineString", () => {
      expect(
        RouteGeoJsonLineStringSchema.safeParse({
          type: "LineString",
          coordinates: [[74.3, 31.5]],
        }).success
      ).toBe(false);

      const oversized = Array.from({ length: 501 }, (_, i) => [74.0 + i * 0.001, 31.5]);
      expect(
        RouteGeoJsonLineStringSchema.safeParse({
          type: "LineString",
          coordinates: oversized,
        }).success
      ).toBe(false);

      expect(
        RouteGeoJsonLineStringSchema.safeParse({
          type: "LineString",
          coordinates: [
            [181, 31.5],
            [74.3, 31.5],
          ],
        }).success
      ).toBe(false);

      expect(
        RouteGeoJsonLineStringSchema.safeParse({
          type: "LineString",
          coordinates: [
            [74.3, -95],
            [74.35, 31.5],
          ],
        }).success
      ).toBe(false);

      expect(
        RouteGeoJsonLineStringSchema.safeParse({
          type: "Polygon",
          coordinates: [
            [74.3, 31.5],
            [74.35, 31.5],
          ],
        }).success
      ).toBe(false);
    });

    it("defaults alert ack action to ACKNOWLEDGE and supports DISMISS", () => {
      expect(AcknowledgeSafetyAlertBodySchema.parse({})).toEqual({ action: "ACKNOWLEDGE" });
      expect(AcknowledgeSafetyAlertBodySchema.parse({ action: "DISMISS" })).toEqual({
        action: "DISMISS",
      });
      expect(AcknowledgeSafetyAlertBodySchema.safeParse({ action: "RESOLVE" }).success).toBe(false);
    });
  });

  describe("formatGuardianAdvisoryMessage (ADR-010 calm advisory wording)", () => {
    it("uses calm check-in advisory phrasing for every alert type without dispatch claims", () => {
      const types = [
        "OFF_ROUTE",
        "UNPLANNED_STOP",
        "LOW_BATTERY",
        "SIGNAL_LOST",
        "MANUAL_EMERGENCY",
      ] as const;

      for (const alertType of types) {
        const msg = formatGuardianAdvisoryMessage(alertType);
        expect(msg.toLowerCase()).toContain("check in");
        expect(msg.toLowerCase()).not.toContain("dispatched");
        expect(msg.toLowerCase()).not.toContain("police on the way");
        expect(msg.toLowerCase()).not.toContain("confirmed danger");
      }
    });
  });

  describe("evaluateOffRouteState", () => {
    const thresholds = { off_route_distance_m: 500, off_route_persist_sec: 45 };
    const t0 = 1_700_000_000_000;

    it("ignores heartbeatOnly, low-accuracy (> 80m), and stale (> 60s) fixes", () => {
      const prior = t0;
      expect(
        evaluateOffRouteState({
          priorOffRouteSinceMs: prior,
          distanceFromRouteM: 900,
          rawAccuracyM: 12,
          heartbeatOnly: true,
          positionAgeSec: 2,
          nowMs: t0 + 60_000,
          rejectAccuracyAboveM: 80,
          positionStaleAfterSec: 60,
          thresholds,
        })
      ).toEqual({ nextOffRouteSinceMs: prior, action: "IGNORE", durationSec: 0 });

      expect(
        evaluateOffRouteState({
          priorOffRouteSinceMs: null,
          distanceFromRouteM: 900,
          rawAccuracyM: 85,
          heartbeatOnly: false,
          positionAgeSec: 2,
          nowMs: t0,
          rejectAccuracyAboveM: 80,
          positionStaleAfterSec: 60,
          thresholds,
        })
      ).toEqual({ nextOffRouteSinceMs: null, action: "IGNORE", durationSec: 0 });

      expect(
        evaluateOffRouteState({
          priorOffRouteSinceMs: null,
          distanceFromRouteM: 900,
          rawAccuracyM: 15,
          heartbeatOnly: false,
          positionAgeSec: 65,
          nowMs: t0,
          rejectAccuracyAboveM: 80,
          positionStaleAfterSec: 60,
          thresholds,
        })
      ).toEqual({ nextOffRouteSinceMs: null, action: "IGNORE", durationSec: 0 });
    });

    it("requires sustained breach >= 45s and resets cleanly on return within corridor", () => {
      const first = evaluateOffRouteState({
        priorOffRouteSinceMs: null,
        distanceFromRouteM: 650,
        rawAccuracyM: 15,
        heartbeatOnly: false,
        positionAgeSec: 1,
        nowMs: t0,
        rejectAccuracyAboveM: 80,
        positionStaleAfterSec: 60,
        thresholds,
      });
      expect(first).toEqual({ nextOffRouteSinceMs: t0, action: "BREACH_PENDING", durationSec: 0 });

      const mid = evaluateOffRouteState({
        priorOffRouteSinceMs: first.nextOffRouteSinceMs,
        distanceFromRouteM: 700,
        rawAccuracyM: 18,
        heartbeatOnly: false,
        positionAgeSec: 1,
        nowMs: t0 + 30_000,
        rejectAccuracyAboveM: 80,
        positionStaleAfterSec: 60,
        thresholds,
      });
      expect(mid).toEqual({ nextOffRouteSinceMs: t0, action: "BREACH_PENDING", durationSec: 30 });

      const sustained = evaluateOffRouteState({
        priorOffRouteSinceMs: mid.nextOffRouteSinceMs,
        distanceFromRouteM: 720,
        rawAccuracyM: 18,
        heartbeatOnly: false,
        positionAgeSec: 1,
        nowMs: t0 + 46_000,
        rejectAccuracyAboveM: 80,
        positionStaleAfterSec: 60,
        thresholds,
      });
      expect(sustained).toEqual({
        nextOffRouteSinceMs: t0,
        action: "BREACH_SUSTAINED",
        durationSec: 46,
      });

      const recovered = evaluateOffRouteState({
        priorOffRouteSinceMs: sustained.nextOffRouteSinceMs,
        distanceFromRouteM: 120,
        rawAccuracyM: 12,
        heartbeatOnly: false,
        positionAgeSec: 1,
        nowMs: t0 + 60_000,
        rejectAccuracyAboveM: 80,
        positionStaleAfterSec: 60,
        thresholds,
      });
      expect(recovered).toEqual({ nextOffRouteSinceMs: null, action: "RECOVERED", durationSec: 0 });
    });
  });

  describe("evaluateUnplannedStopState", () => {
    const thresholds = {
      unplanned_stop_radius_m: 40,
      unplanned_stop_persist_sec: 300,
      unplanned_stop_min_dest_distance_m: 300,
    };
    const t0 = 1_700_000_000_000;
    const origin = { lat: 31.5204, lng: 74.3587 };
    const farDest = { lat: 31.6, lng: 74.3587 }; // ~8.8 km away
    const nearDest = { lat: 31.521, lng: 74.3587 }; // ~67 m away

    it("tracks stationary anchor, suppresses near destination or active CHAI/FUEL flares, and triggers after 300s", () => {
      const initial = evaluateUnplannedStopState({
        priorStopAnchor: null,
        lat: origin.lat,
        lng: origin.lng,
        destination: farDest,
        hasActiveChaiOrFuelFlare: false,
        nowMs: t0,
        thresholds,
      });
      expect(initial.action).toBe("MOVED");

      // Stationary for 2 minutes (< 300s): pending.
      const pending = evaluateUnplannedStopState({
        priorStopAnchor: initial.nextStopAnchor,
        lat: origin.lat + 0.00005, // ~5.5 m jitter
        lng: origin.lng,
        destination: farDest,
        hasActiveChaiOrFuelFlare: false,
        nowMs: t0 + 120_000,
        thresholds,
      });
      expect(pending.action).toBe("STOP_PENDING");
      expect(pending.nextStopAnchor.startedAtMs).toBe(t0);

      // Stationary >= 300s but near destination (<= 300m): suppressed.
      const nearDestRes = evaluateUnplannedStopState({
        priorStopAnchor: pending.nextStopAnchor,
        lat: origin.lat,
        lng: origin.lng,
        destination: nearDest,
        hasActiveChaiOrFuelFlare: false,
        nowMs: t0 + 310_000,
        thresholds,
      });
      expect(nearDestRes.action).toBe("STOP_SUPPRESSED_DEST");

      // Stationary >= 300s far from destination but with active CHAI/FUEL flare: suppressed.
      const flareSuppressed = evaluateUnplannedStopState({
        priorStopAnchor: pending.nextStopAnchor,
        lat: origin.lat,
        lng: origin.lng,
        destination: farDest,
        hasActiveChaiOrFuelFlare: true,
        nowMs: t0 + 310_000,
        thresholds,
      });
      expect(flareSuppressed.action).toBe("STOP_SUPPRESSED_FLARE");

      // Stationary >= 300s far from destination without flare: sustained unplanned stop.
      const sustained = evaluateUnplannedStopState({
        priorStopAnchor: pending.nextStopAnchor,
        lat: origin.lat,
        lng: origin.lng,
        destination: farDest,
        hasActiveChaiOrFuelFlare: false,
        nowMs: t0 + 310_000,
        thresholds,
      });
      expect(sustained.action).toBe("STOP_SUSTAINED");
      expect(sustained.durationSec).toBe(310);

      // Moving >= 40m resets anchor and returns MOVED.
      const moved = evaluateUnplannedStopState({
        priorStopAnchor: sustained.nextStopAnchor,
        lat: origin.lat + 0.001, // ~111 m north
        lng: origin.lng,
        destination: farDest,
        hasActiveChaiOrFuelFlare: false,
        nowMs: t0 + 330_000,
        thresholds,
      });
      expect(moved.action).toBe("MOVED");
      expect(moved.nextStopAnchor.startedAtMs).toBe(t0 + 330_000);
    });
  });
});
