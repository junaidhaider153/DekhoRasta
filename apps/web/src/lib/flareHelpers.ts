import {
  ClientToServerEvents,
  type FlareType,
  type ParticipantRole,
  type RoadFlareDto,
} from "@rastalive/contracts";

export const EMERGENCY_HOLD_DURATION_MS = 1_200;
export const FLARE_ACK_TIMEOUT_MS = 5_000;

export interface FlareMeta {
  type: FlareType;
  label: string;
  shortLabel: string;
  icon: string;
  urgent: boolean;
  requiresHold: boolean;
}

export const FLARE_LIST: readonly FlareMeta[] = [
  { type: "CHAI", label: "Chai Stop", shortLabel: "Chai", icon: "☕", urgent: false, requiresHold: false },
  { type: "FUEL", label: "Fuel Stop", shortLabel: "Fuel", icon: "⛽", urgent: false, requiresHold: false },
  { type: "PUNCTURE", label: "Puncture", shortLabel: "Puncture", icon: "🛞", urgent: false, requiresHold: false },
  { type: "TRAFFIC", label: "Heavy Traffic", shortLabel: "Traffic", icon: "🚦", urgent: false, requiresHold: false },
  { type: "WAIT_UP", label: "Wait Up", shortLabel: "Wait Up", icon: "✋", urgent: false, requiresHold: false },
  { type: "REACHED", label: "Reached", shortLabel: "Reached", icon: "🏁", urgent: false, requiresHold: false },
  {
    type: "EMERGENCY",
    label: "Emergency",
    shortLabel: "Hold: Emergency",
    icon: "🚨",
    urgent: true,
    requiresHold: true,
  },
] as const;

export function getFlareMeta(type: FlareType): FlareMeta {
  return FLARE_LIST.find((item) => item.type === type) ?? FLARE_LIST[0]!;
}

export function canRoleSendFlare(role: ParticipantRole): boolean {
  return role === "CREATOR" || role === "TRAVELER" || role === "GUIDE";
}

export function canResolveFlare(
  flare: Pick<RoadFlareDto, "participantId">,
  participantId: string,
  role: ParticipantRole
): boolean {
  return flare.participantId === participantId || role === "CREATOR";
}

/**
 * Returns only ACTIVE, unexpired flares using serverOffsetMs (= serverTime - Date.now()),
 * sorted with EMERGENCY first and newest first.
 */
export function filterActiveFlares(
  flares: RoadFlareDto[],
  nowMs: number,
  serverOffsetMs: number
): RoadFlareDto[] {
  const adjustedNowMs = nowMs + serverOffsetMs;
  return flares
    .filter((f) => {
      if (f.status !== "ACTIVE") return false;
      const expMs = Date.parse(f.expiresAt);
      return Number.isFinite(expMs) && expMs > adjustedNowMs;
    })
    .sort((a, b) => {
      if (a.flareType === "EMERGENCY" && b.flareType !== "EMERGENCY") return -1;
      if (b.flareType === "EMERGENCY" && a.flareType !== "EMERGENCY") return 1;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
}

export function formatFlareRelativeAge(
  createdAtIso: string,
  nowMs: number,
  serverOffsetMs: number
): string {
  const createdMs = Date.parse(createdAtIso);
  if (!Number.isFinite(createdMs)) return "Just now";
  const ageSec = Math.max(0, Math.round((nowMs + serverOffsetMs - createdMs) / 1000));
  if (ageSec < 10) return "Just now";
  if (ageSec < 60) return `${ageSec}s ago`;
  const mins = Math.floor(ageSec / 60);
  return `${mins}m ago`;
}

export interface PendingFlareAttempt {
  idempotencyKey: string;
  flareType: FlareType;
  lat: number;
  lng: number;
  note?: string;
}

export interface FlareAckSocketLike {
  connected: boolean;
  timeout(ms: number): {
    emitWithAck(
      event: typeof ClientToServerEvents.ROADFLARE_CREATE,
      payload: {
        idempotencyKey: string;
        flareType: FlareType;
        lat: number;
        lng: number;
        note?: string;
      }
    ): Promise<{ ok: boolean; flareId?: string; error?: string }>;
  };
}

export function createPendingFlareAttempt(input: {
  flareType: FlareType;
  lat: number;
  lng: number;
  note?: string;
  generateId?: () => string;
}): PendingFlareAttempt {
  const idempotencyKey = input.generateId ? input.generateId() : crypto.randomUUID();
  return {
    idempotencyKey,
    flareType: input.flareType,
    lat: input.lat,
    lng: input.lng,
    ...(input.note?.trim() ? { note: input.note.trim().slice(0, 80) } : {}),
  };
}

/**
 * Sends a durable Road Flare with server ack timeout (CLIENT_SPEC.md §3).
 * On offline/timeout/error, returns { ok: false } while caller retains the exact same
 * `attempt.idempotencyKey` for safe deduplicated retry.
 */
export async function sendDurableFlare(
  socket: FlareAckSocketLike | null,
  attempt: PendingFlareAttempt,
  timeoutMs = FLARE_ACK_TIMEOUT_MS
): Promise<{ ok: true; flareId: string } | { ok: false; error: string }> {
  if (!socket || !socket.connected) {
    return { ok: false, error: "Offline — tap Retry when reconnected." };
  }

  try {
    const res = await socket.timeout(timeoutMs).emitWithAck(
      ClientToServerEvents.ROADFLARE_CREATE,
      {
        idempotencyKey: attempt.idempotencyKey,
        flareType: attempt.flareType,
        lat: attempt.lat,
        lng: attempt.lng,
        ...(attempt.note ? { note: attempt.note } : {}),
      }
    );

    if (res?.ok && typeof res.flareId === "string") {
      return { ok: true, flareId: res.flareId };
    }
    return { ok: false, error: res?.error ?? "Flare was not acknowledged." };
  } catch {
    return { ok: false, error: "Request timed out — tap Retry." };
  }
}

/**
 * Pure press-and-hold timer controller for EMERGENCY flares (cancels cleanly on early release).
 */
export function createHoldController(
  onTrigger: () => void,
  durationMs = EMERGENCY_HOLD_DURATION_MS
): {
  start: () => void;
  cancel: () => void;
  isHolding: () => boolean;
} {
  let timer: ReturnType<typeof setTimeout> | null = null;

  return {
    start() {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        onTrigger();
      }, durationMs);
    },
    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
    isHolding() {
      return timer !== null;
    },
  };
}

export interface AudioContextLike {
  state: string;
  currentTime: number;
  destination: unknown;
  resume(): Promise<void>;
  createOscillator(): {
    type: string;
    frequency: { setValueAtTime(value: number, time: number): void };
    connect(dest: unknown): void;
    start(time?: number): void;
    stop(time?: number): void;
  };
  createGain(): {
    gain: {
      setValueAtTime(value: number, time: number): void;
      exponentialRampToValueAtTime(value: number, time: number): void;
    };
    connect(dest: unknown): void;
  };
}

export function primeAudioContext(
  ref: { current: AudioContextLike | null },
  AudioCtxCtor?: new () => AudioContextLike
): void {
  try {
    const Ctor =
      AudioCtxCtor ??
      (typeof window !== "undefined"
        ? ((window.AudioContext ??
            (window as unknown as { webkitAudioContext?: new () => AudioContextLike })
              .webkitAudioContext) as (new () => AudioContextLike) | undefined)
        : undefined);
    if (!Ctor) return;
    if (!ref.current) {
      ref.current = new Ctor();
    }
    if (ref.current.state === "suspended") {
      void ref.current.resume().catch(() => {});
    }
  } catch {
    // Ignore audio context restrictions on iOS Safari / locked autoplay policies.
  }
}

export function triggerFlareAlertFeedback(
  flareType: FlareType,
  audioCtxRef: { current: AudioContextLike | null },
  vibrateFn?: (pattern: number | number[]) => boolean
): { vibrated: boolean; chimed: boolean } {
  let vibrated = false;
  let chimed = false;

  // Feature-detected vibration wrapped in try/catch (not supported on iOS Safari).
  try {
    const vibrate =
      vibrateFn ??
      (typeof navigator !== "undefined" && typeof navigator.vibrate === "function"
        ? navigator.vibrate.bind(navigator)
        : undefined);
    if (vibrate) {
      vibrated = Boolean(vibrate(flareType === "EMERGENCY" ? [200, 100, 200, 100, 300] : [120]));
    }
  } catch {
    vibrated = false;
  }

  // Feature-detected Web Audio chime wrapped in try/catch.
  try {
    const ctx = audioCtxRef.current;
    if (ctx) {
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = flareType === "EMERGENCY" ? "sawtooth" : "sine";
      osc.frequency.setValueAtTime(flareType === "EMERGENCY" ? 880 : 660, now);
      if (flareType === "EMERGENCY") {
        osc.frequency.setValueAtTime(660, now + 0.16);
      }
      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + (flareType === "EMERGENCY" ? 0.35 : 0.2));
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + (flareType === "EMERGENCY" ? 0.36 : 0.22));
      chimed = true;
    }
  } catch {
    chimed = false;
  }

  return { vibrated, chimed };
}
