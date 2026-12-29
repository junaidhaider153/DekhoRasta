import {
  ClientToServerEvents,
  type FlareType,
} from "@rastalive/contracts";

export const MOBILE_EMERGENCY_HOLD_MS = 1_200;
export const MOBILE_FLARE_ACK_TIMEOUT_MS = 5_000;

export interface MobileFlareOption {
  type: FlareType;
  label: string;
  requiresHold: boolean;
}

export const MOBILE_FLARE_OPTIONS: readonly MobileFlareOption[] = [
  { type: "CHAI", label: "Chai", requiresHold: false },
  { type: "FUEL", label: "Fuel", requiresHold: false },
  { type: "WAIT_UP", label: "Wait Up", requiresHold: false },
  { type: "PUNCTURE", label: "Puncture", requiresHold: false },
  { type: "TRAFFIC", label: "Traffic", requiresHold: false },
  { type: "REACHED", label: "Reached", requiresHold: false },
  { type: "EMERGENCY", label: "Hold: Emergency", requiresHold: true },
] as const;

export interface FlareSocketLike {
  readonly connected: boolean;
  emit(
    event: string,
    payload: {
      idempotencyKey: string;
      flareType: FlareType;
      lat: number;
      lng: number;
    },
    ack: (res: { ok: boolean; flareId?: string; error?: string }) => void
  ): void;
}

export type FlareDeliveryState =
  | { status: "IDLE" }
  | { status: "SENDING"; flareType: FlareType; idempotencyKey: string }
  | { status: "SENT"; flareType: FlareType; idempotencyKey: string; flareId: string }
  | {
      status: "FAILED";
      flareType: FlareType;
      idempotencyKey: string;
      lat: number;
      lng: number;
      reason: string;
    };

/**
 * Generates an RFC 4122 v4 UUID safely in both Node 24 and React Native Hermes.
 */
export function generateUuidV4(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (arr: Uint8Array) => Uint8Array } };
  if (typeof g.crypto?.randomUUID === "function") {
    return g.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof g.crypto?.getRandomValues === "function") {
    g.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Foreground Road Flare sender with offline "Failed · Retry" reusing the exact UUID idempotencyKey.
 */
export class MobileFlareSender {
  private state: FlareDeliveryState = { status: "IDLE" };
  private readonly getSocket: () => FlareSocketLike | null;
  private readonly timeoutMs: number;
  private readonly onStateChange?: (next: FlareDeliveryState) => void;

  constructor(params: {
    getSocket: () => FlareSocketLike | null;
    timeoutMs?: number;
    onStateChange?: (next: FlareDeliveryState) => void;
  }) {
    this.getSocket = params.getSocket;
    this.timeoutMs = params.timeoutMs ?? MOBILE_FLARE_ACK_TIMEOUT_MS;
    this.onStateChange = params.onStateChange;
  }

  public getState(): FlareDeliveryState {
    return this.state;
  }

  private setState(next: FlareDeliveryState): void {
    this.state = next;
    this.onStateChange?.(next);
  }

  public reset(): void {
    this.setState({ status: "IDLE" });
  }

  public send(
    flareType: FlareType,
    coords: { lat: number; lng: number },
    explicitKey?: string
  ): Promise<FlareDeliveryState> {
    const idempotencyKey = explicitKey ?? generateUuidV4();
    const socket = this.getSocket();

    if (!socket || !socket.connected) {
      const failed: FlareDeliveryState = {
        status: "FAILED",
        flareType,
        idempotencyKey,
        lat: coords.lat,
        lng: coords.lng,
        reason: "Offline — tap Retry when connected.",
      };
      this.setState(failed);
      return Promise.resolve(failed);
    }

    this.setState({ status: "SENDING", flareType, idempotencyKey });

    return new Promise<FlareDeliveryState>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const failed: FlareDeliveryState = {
          status: "FAILED",
          flareType,
          idempotencyKey,
          lat: coords.lat,
          lng: coords.lng,
          reason: "Server did not confirm in time — tap Retry.",
        };
        this.setState(failed);
        resolve(failed);
      }, this.timeoutMs);

      socket.emit(
        ClientToServerEvents.ROADFLARE_CREATE,
        {
          idempotencyKey,
          flareType,
          lat: coords.lat,
          lng: coords.lng,
        },
        (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);

          if (res?.ok && res.flareId) {
            const sent: FlareDeliveryState = {
              status: "SENT",
              flareType,
              idempotencyKey,
              flareId: res.flareId,
            };
            this.setState(sent);
            resolve(sent);
            return;
          }

          const failed: FlareDeliveryState = {
            status: "FAILED",
            flareType,
            idempotencyKey,
            lat: coords.lat,
            lng: coords.lng,
            reason: res?.error ?? "Could not send flare — tap Retry.",
          };
          this.setState(failed);
          resolve(failed);
        }
      );
    });
  }

  /**
   * Retries a failed flare using the EXACT same idempotencyKey so server deduplication prevents duplicates.
   */
  public retry(): Promise<FlareDeliveryState> {
    if (this.state.status !== "FAILED") {
      return Promise.resolve(this.state);
    }
    const { flareType, idempotencyKey, lat, lng } = this.state;
    return this.send(flareType, { lat, lng }, idempotencyKey);
  }
}
