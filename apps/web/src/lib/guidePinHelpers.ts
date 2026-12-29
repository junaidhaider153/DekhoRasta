import {
  ClientToServerEvents,
  googleMapsDeepLink,
  type GuideWaypointDto,
  type ParticipantRole,
  type TripMode,
} from "@rastalive/contracts";

export const MAX_ACTIVE_GUIDE_PINS = 3;
export const MAX_GUIDE_PIN_LABEL_LENGTH = 40;
export const GUIDE_PIN_TTL_MINUTES = 30;
export const GUIDE_PIN_ACK_TIMEOUT_MS = 8_000;

export const GUIDE_PIN_PRESETS: readonly string[] = [
  "Turn left",
  "Turn right",
  "Right here",
  "Park here",
];

export interface PendingGuidePinAttempt {
  idempotencyKey: string;
  label: string;
  lat: number;
  lng: number;
}

export interface GuidePinAckSocketLike {
  connected: boolean;
  emit(
    event: typeof ClientToServerEvents.GUIDEPIN_CREATE,
    payload: PendingGuidePinAttempt,
    ack: (res: { ok: boolean; pinId?: string; error?: string }) => void
  ): void;
}

export type GuidePinSendResult =
  | { ok: true; pinId: string }
  | { ok: false; error: string };

export function canRoleManageGuidePins(
  mode: TripMode | undefined,
  role: ParticipantRole
): boolean {
  return mode === "GUIDE_ME" && (role === "GUIDE" || role === "CREATOR");
}

export function validateGuidePinLabel(
  raw: string
): { valid: true; label: string } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: "Enter a short pin label (1–40 characters)." };
  }
  if (trimmed.length > MAX_GUIDE_PIN_LABEL_LENGTH) {
    return {
      valid: false,
      error: `Label must be ${MAX_GUIDE_PIN_LABEL_LENGTH} characters or fewer.`,
    };
  }
  return { valid: true, label: trimmed };
}

export function filterActiveGuidePins(
  pins: readonly GuideWaypointDto[],
  nowMs: number,
  serverOffsetMs: number
): GuideWaypointDto[] {
  const adjustedNow = nowMs + serverOffsetMs;
  return pins
    .filter((pin) => {
      if (!pin.active) return false;
      const expMs = Date.parse(pin.expiresAt);
      return Number.isFinite(expMs) && expMs > adjustedNow;
    })
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export function formatPinRemainingTime(
  expiresAtIso: string,
  nowMs: number,
  serverOffsetMs: number
): string {
  const expMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expMs)) return "";
  const remainingSec = Math.floor((expMs - (nowMs + serverOffsetMs)) / 1000);
  if (remainingSec <= 0) return "Expired";
  if (remainingSec < 60) return "<1m left";
  const remainingMin = Math.ceil(remainingSec / 60);
  return `${remainingMin}m left`;
}

export function createPendingGuidePinAttempt(params: {
  label: string;
  lat: number;
  lng: number;
  idempotencyKey?: string;
}): PendingGuidePinAttempt {
  return {
    idempotencyKey: params.idempotencyKey ?? crypto.randomUUID(),
    label: params.label.trim(),
    lat: params.lat,
    lng: params.lng,
  };
}

/**
 * Sends a durable Guide Pin with persist-before-ack timeout handling.
 * On failure, callers retain the PendingGuidePinAttempt so Retry reuses the exact idempotencyKey.
 */
export function sendDurableGuidePin(
  socket: GuidePinAckSocketLike | null,
  attempt: PendingGuidePinAttempt,
  timeoutMs: number = GUIDE_PIN_ACK_TIMEOUT_MS
): Promise<GuidePinSendResult> {
  if (!socket || !socket.connected) {
    return Promise.resolve({
      ok: false,
      error: "Offline — tap Retry once reconnected.",
    });
  }

  return new Promise<GuidePinSendResult>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        error: "Server did not confirm pin in time — tap Retry.",
      });
    }, timeoutMs);

    try {
      socket.emit(ClientToServerEvents.GUIDEPIN_CREATE, attempt, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (res?.ok && res.pinId) {
          resolve({ ok: true, pinId: res.pinId });
        } else {
          const errCode = res?.error;
          const message =
            errCode === "PIN_LIMIT_REACHED"
              ? "Maximum 3 active pins reached. Clear one first."
              : errCode === "RATE_LIMITED"
                ? "Too many pins dropped. Wait a moment and retry."
                : errCode || "Guide pin could not be saved.";
          resolve({ ok: false, error: message });
        }
      });
    } catch {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: "Could not send Guide pin." });
    }
  });
}

export function buildGuidePinMapsUrl(pin: { lat: number; lng: number }): string {
  return googleMapsDeepLink(pin.lat, pin.lng);
}
