import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientToServerEvents, type RoadFlareDto } from "@rastalive/contracts";
import {
  EMERGENCY_HOLD_DURATION_MS,
  canResolveFlare,
  canRoleSendFlare,
  createHoldController,
  createPendingFlareAttempt,
  filterActiveFlares,
  primeAudioContext,
  sendDurableFlare,
  triggerFlareAlertFeedback,
  type AudioContextLike,
  type FlareAckSocketLike,
} from "./flareHelpers";

describe("Hold-to-send EMERGENCY controller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("cancels cleanly when released early and triggers once when held for full duration", () => {
    const onTrigger = vi.fn();
    const hold = createHoldController(onTrigger, EMERGENCY_HOLD_DURATION_MS);

    // Early release cancels cleanly
    hold.start();
    expect(hold.isHolding()).toBe(true);
    vi.advanceTimersByTime(EMERGENCY_HOLD_DURATION_MS - 100);
    hold.cancel();
    expect(hold.isHolding()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(onTrigger).not.toHaveBeenCalled();

    // Full hold triggers exactly once
    hold.start();
    vi.advanceTimersByTime(EMERGENCY_HOLD_DURATION_MS);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(hold.isHolding()).toBe(false);
  });
});

describe("Durable flare send & Failed · Retry idempotencyKey reuse", () => {
  it("fails cleanly while offline or timed out and reuses the exact same idempotencyKey on retry", async () => {
    const attempt = createPendingFlareAttempt({
      flareType: "PUNCTURE",
      lat: 31.52,
      lng: 74.35,
      generateId: () => "11111111-1111-4111-8111-111111111111",
    });

    const emitWithAck = vi.fn<
      (
        event: typeof ClientToServerEvents.ROADFLARE_CREATE,
        payload: { idempotencyKey: string }
      ) => Promise<{ ok: boolean; flareId?: string; error?: string }>
    >();

    // 1. Offline socket -> fails immediately without losing idempotencyKey
    const offlineSocket: FlareAckSocketLike = {
      connected: false,
      timeout: () => ({ emitWithAck }),
    };
    const offlineRes = await sendDurableFlare(offlineSocket, attempt);
    expect(offlineRes.ok).toBe(false);
    expect(emitWithAck).not.toHaveBeenCalled();

    // 2. Timeout failure on first online attempt
    emitWithAck.mockRejectedValueOnce(new Error("operation has timed out"));
    const onlineSocket: FlareAckSocketLike = {
      connected: true,
      timeout: () => ({ emitWithAck }),
    };
    const timedOutRes = await sendDurableFlare(onlineSocket, attempt);
    expect(timedOutRes.ok).toBe(false);
    expect(emitWithAck).toHaveBeenCalledTimes(1);
    expect(emitWithAck.mock.calls[0]?.[1].idempotencyKey).toBe(
      "11111111-1111-4111-8111-111111111111"
    );

    // 3. Retry reuses the EXACT same idempotencyKey and succeeds
    emitWithAck.mockResolvedValueOnce({
      ok: true,
      flareId: "22222222-2222-4222-8222-222222222222",
    });
    const retryRes = await sendDurableFlare(onlineSocket, attempt);
    expect(retryRes).toEqual({ ok: true, flareId: "22222222-2222-4222-8222-222222222222" });
    expect(emitWithAck).toHaveBeenCalledTimes(2);
    expect(emitWithAck.mock.calls[1]?.[1].idempotencyKey).toBe(
      "11111111-1111-4111-8111-111111111111"
    );
  });
});

describe("Active flare filtering, expiry, and role permissions", () => {
  const baseNow = Date.parse("2026-12-29T10:00:00.000Z");

  const makeFlare = (overrides: Partial<RoadFlareDto>): RoadFlareDto => ({
    id: "33333333-3333-4333-8333-333333333333",
    roomId: "44444444-4444-4444-8444-444444444444",
    participantId: "55555555-5555-4555-8555-555555555555",
    displayName: "Car 1",
    flareType: "CHAI",
    lat: 31.5,
    lng: 74.3,
    note: null,
    status: "ACTIVE",
    createdAt: new Date(baseNow - 60_000).toISOString(),
    expiresAt: new Date(baseNow + 10 * 60_000).toISOString(),
    ...overrides,
  });

  it("filters out expired and resolved flares using serverOffset and prioritizes EMERGENCY first", () => {
    const chai = makeFlare({ id: "00000000-0000-4000-8000-000000000001", flareType: "CHAI" });
    const emergency = makeFlare({
      id: "00000000-0000-4000-8000-000000000002",
      flareType: "EMERGENCY",
      createdAt: new Date(baseNow - 120_000).toISOString(),
    });
    const expired = makeFlare({
      id: "00000000-0000-4000-8000-000000000003",
      expiresAt: new Date(baseNow - 1_000).toISOString(),
    });
    const resolved = makeFlare({
      id: "00000000-0000-4000-8000-000000000004",
      status: "RESOLVED",
    });

    const active = filterActiveFlares([chai, expired, resolved, emergency], baseNow, 0);
    expect(active.map((f) => f.id)).toEqual([emergency.id, chai.id]);
  });

  it("enforces role send & resolve permissions", () => {
    expect(canRoleSendFlare("CREATOR")).toBe(true);
    expect(canRoleSendFlare("TRAVELER")).toBe(true);
    expect(canRoleSendFlare("GUIDE")).toBe(true);
    expect(canRoleSendFlare("VIEWER")).toBe(false);
    expect(canRoleSendFlare("GUARDIAN")).toBe(false);

    const flare = { participantId: "owner-id" };
    expect(canResolveFlare(flare, "owner-id", "TRAVELER")).toBe(true);
    expect(canResolveFlare(flare, "creator-id", "CREATOR")).toBe(true);
    expect(canResolveFlare(flare, "other-id", "TRAVELER")).toBe(false);
    expect(canResolveFlare(flare, "viewer-id", "VIEWER")).toBe(false);
  });
});

describe("Safe audio & vibration fallback (iOS Safari / autoplay restrictions)", () => {
  it("never throws when AudioContext or vibrate are missing or throw", () => {
    const ref: { current: AudioContextLike | null } = { current: null };

    // Missing AudioContext & missing vibrate
    expect(() => primeAudioContext(ref)).not.toThrow();
    expect(triggerFlareAlertFeedback("CHAI", ref)).toEqual({ vibrated: false, chimed: false });

    // Throwing vibrate & throwing AudioContext constructor/methods
    const throwingVibrate = () => {
      throw new Error("NotAllowedError");
    };
    class ThrowingAudioCtx implements AudioContextLike {
      state = "suspended";
      currentTime = 0;
      destination = {};
      resume = async () => {
        throw new Error("AutoplayBlocked");
      };
      createOscillator = () => {
        throw new Error("AudioError");
      };
      createGain = () => {
        throw new Error("AudioError");
      };
    }

    expect(() => primeAudioContext(ref, ThrowingAudioCtx)).not.toThrow();
    expect(triggerFlareAlertFeedback("EMERGENCY", ref, throwingVibrate)).toEqual({
      vibrated: false,
      chimed: false,
    });

    // Working mock AudioContext & vibrate succeed cleanly
    const startSpy = vi.fn();
    const stopSpy = vi.fn();
    const okRef: { current: AudioContextLike | null } = {
      current: {
        state: "running",
        currentTime: 0,
        destination: {},
        resume: async () => {},
        createOscillator: () => ({
          type: "sine",
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          start: startSpy,
          stop: stopSpy,
        }),
        createGain: () => ({
          gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: vi.fn(),
        }),
      },
    };
    const okVibrate = vi.fn(() => true);
    expect(triggerFlareAlertFeedback("EMERGENCY", okRef, okVibrate)).toEqual({
      vibrated: true,
      chimed: true,
    });
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });
});
