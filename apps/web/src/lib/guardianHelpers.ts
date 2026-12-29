import type { ParticipantDto, SafetyAlertDto } from "@rastalive/contracts";

export interface EmergencyHelpline {
  id: string;
  number: string;
  href: string;
  label: string;
  sublabel: string;
}

/**
 * User-initiated Pakistan emergency helper shortcuts (ADR-010).
 * Strictly tel: links — DekhoRasta is NOT a certified emergency dispatch service.
 */
export const EMERGENCY_HELPLINES: readonly EmergencyHelpline[] = [
  {
    id: "police",
    number: "15",
    href: "tel:15",
    label: "Police",
    sublabel: "Pakistan Police Emergency",
  },
  {
    id: "rescue",
    number: "1122",
    href: "tel:1122",
    label: "Rescue 1122",
    sublabel: "Ambulance & Rescue Services",
  },
  {
    id: "motorway",
    number: "130",
    href: "tel:130",
    label: "Motorway Police",
    sublabel: "NHMP Highway Helpline",
  },
] as const;

export const EMERGENCY_NON_DISPATCH_DISCLAIMER =
  "DekhoRasta is not an emergency dispatch service and does not automatically contact police or rescue.";

export function formatEmergencyGpsCopyText(
  traveler: Pick<ParticipantDto, "displayName" | "location"> | null | undefined
): { hasFix: boolean; copyText: string; summaryLine: string } {
  if (!traveler?.location) {
    return {
      hasFix: false,
      copyText: "No live GPS coordinates available yet for this trip.",
      summaryLine: "Waiting for traveler's first GPS fix.",
    };
  }

  const { lat, lng, accuracyM, capturedAt } = traveler.location;
  const latStr = lat.toFixed(6);
  const lngStr = lng.toFixed(6);
  const accStr = `±${Math.round(accuracyM)}m`;

  return {
    hasFix: true,
    copyText: `DekhoRasta Safe Trip GPS (${traveler.displayName}): ${latStr}, ${lngStr} (${accStr}, captured ${capturedAt})`,
    summaryLine: `${latStr}, ${lngStr} (${accStr})`,
  };
}

export function formatAlertTypeLabel(alertType: SafetyAlertDto["alertType"]): string {
  switch (alertType) {
    case "OFF_ROUTE":
      return "Route Check-In";
    case "UNPLANNED_STOP":
      return "Unplanned Stop";
    case "LOW_BATTERY":
      return "Low Battery";
    case "SIGNAL_LOST":
      return "Signal Check-In";
    case "MANUAL_EMERGENCY":
      return "Emergency Alert";
  }
}

/**
 * Keeps OPEN and ACKNOWLEDGED advisory alerts sorted with newest first (OPEN above ACKNOWLEDGED).
 */
export function filterVisibleSafetyAlerts(alerts: SafetyAlertDto[]): SafetyAlertDto[] {
  return alerts
    .filter((a) => a.status === "OPEN" || a.status === "ACKNOWLEDGED")
    .sort((a, b) => {
      if (a.status === "OPEN" && b.status !== "OPEN") return -1;
      if (b.status === "OPEN" && a.status !== "OPEN") return 1;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
}

export function formatAlertRelativeAge(
  createdAtIso: string,
  nowMs: number,
  serverOffsetMs: number
): string {
  const createdMs = Date.parse(createdAtIso);
  if (!Number.isFinite(createdMs)) return "just now";
  const ageSec = Math.max(0, Math.round((nowMs + serverOffsetMs - createdMs) / 1000));
  if (ageSec < 10) return "just now";
  if (ageSec < 60) return `${ageSec}s ago`;
  const mins = Math.floor(ageSec / 60);
  return `${mins}m ago`;
}

/**
 * Converts a URL-safe base64 VAPID public key into a Uint8Array for PushManager.subscribe().
 */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function isWebPushSupported(vapidPublicKey: string | undefined): boolean {
  if (!vapidPublicKey || vapidPublicKey.trim().length < 20) return false;
  if (typeof window === "undefined") return false;
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}
