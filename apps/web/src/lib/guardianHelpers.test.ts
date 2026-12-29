import type { SafetyAlertDto } from "@rastalive/contracts";
import { describe, expect, it } from "vitest";
import {
  EMERGENCY_HELPLINES,
  EMERGENCY_NON_DISPATCH_DISCLAIMER,
  filterVisibleSafetyAlerts,
  formatAlertTypeLabel,
  formatEmergencyGpsCopyText,
  urlBase64ToUint8Array,
} from "./guardianHelpers";

describe("Guardian view & EmergencySheet helpers (T2.5)", () => {
  it("exposes Pakistan tel:15, tel:1122, and tel:130 helplines and explicit non-dispatch disclaimer", () => {
    expect(EMERGENCY_HELPLINES.map((h) => h.href)).toEqual([
      "tel:15",
      "tel:1122",
      "tel:130",
    ]);
    expect(EMERGENCY_HELPLINES.map((h) => h.number)).toEqual(["15", "1122", "130"]);
    expect(EMERGENCY_NON_DISPATCH_DISCLAIMER).toContain("not an emergency dispatch service");
    expect(EMERGENCY_NON_DISPATCH_DISCLAIMER).toContain("does not automatically contact police");
  });

  it("formats Copy GPS text with coordinates + timestamp when available and clear fallback when absent", () => {
    const noFix = formatEmergencyGpsCopyText(null);
    expect(noFix.hasFix).toBe(false);
    expect(noFix.copyText).toContain("No live GPS coordinates available");

    const capturedAt = "2026-12-29T18:00:00.000Z";
    const withFix = formatEmergencyGpsCopyText({
      displayName: "Amina",
      location: {
        participantId: "11111111-1111-4111-8111-111111111111",
        lat: 31.520412,
        lng: 74.358741,
        accuracyM: 14.4,
        speedMps: 12,
        headingDeg: 90,
        batteryPct: 68,
        sequence: 5,
        capturedAt,
        receivedAt: capturedAt,
      },
    });
    expect(withFix.hasFix).toBe(true);
    expect(withFix.copyText).toContain("31.520412, 74.358741");
    expect(withFix.copyText).toContain("±14m");
    expect(withFix.copyText).toContain(capturedAt);
    expect(withFix.summaryLine).toContain("31.520412, 74.358741");
  });

  it("filters safety alerts to OPEN/ACKNOWLEDGED with OPEN prioritized and newest first", () => {
    const base = {
      roomId: "11111111-1111-4111-8111-111111111111",
      participantId: "22222222-2222-4222-8222-222222222222",
      advisoryMessage: "Check in with traveler.",
    };
    const alerts: SafetyAlertDto[] = [
      {
        ...base,
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        alertType: "LOW_BATTERY",
        status: "RESOLVED",
        createdAt: "2026-12-29T18:05:00.000Z",
      },
      {
        ...base,
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        alertType: "OFF_ROUTE",
        status: "ACKNOWLEDGED",
        createdAt: "2026-12-29T18:04:00.000Z",
      },
      {
        ...base,
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
        alertType: "UNPLANNED_STOP",
        status: "OPEN",
        createdAt: "2026-12-29T18:02:00.000Z",
      },
      {
        ...base,
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
        alertType: "SIGNAL_LOST",
        status: "OPEN",
        createdAt: "2026-12-29T18:03:00.000Z",
      },
      {
        ...base,
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5",
        alertType: "LOW_BATTERY",
        status: "DISMISSED",
        createdAt: "2026-12-29T18:06:00.000Z",
      },
    ];

    const visible = filterVisibleSafetyAlerts(alerts);
    expect(visible.map((a) => a.id)).toEqual([
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
    ]);
  });

  it("formats human alert titles and decodes URL-safe base64 VAPID keys", () => {
    expect(formatAlertTypeLabel("OFF_ROUTE")).toBe("Route Check-In");
    expect(formatAlertTypeLabel("UNPLANNED_STOP")).toBe("Unplanned Stop");
    expect(formatAlertTypeLabel("LOW_BATTERY")).toBe("Low Battery");
    expect(formatAlertTypeLabel("SIGNAL_LOST")).toBe("Signal Check-In");
    expect(formatAlertTypeLabel("MANUAL_EMERGENCY")).toBe("Emergency Alert");

    const bytes = urlBase64ToUint8Array("SGVsbG8");
    expect(Array.from(bytes)).toEqual([72, 101, 108, 108, 111]);
  });
});
