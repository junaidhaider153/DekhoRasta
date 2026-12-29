import { ClientToServerEvents } from "@rastalive/contracts";
import { describe, expect, it, vi } from "vitest";
import { MobileFlareSender, type FlareSocketLike } from "./flareSender";

describe("Mobile foreground Road Flare sender with Failed · Retry idempotencyKey reuse (T2.2)", () => {
  it("transitions to FAILED when offline and reuses the EXACT same UUID idempotencyKey on retry", async () => {
    let connected = false;
    const emittedPayloads: Array<{ idempotencyKey: string; flareType: string }> = [];

    const mockSocket: FlareSocketLike = {
      get connected() {
        return connected;
      },
      emit: vi.fn((event, payload, ack) => {
        expect(event).toBe(ClientToServerEvents.ROADFLARE_CREATE);
        emittedPayloads.push({
          idempotencyKey: payload.idempotencyKey,
          flareType: payload.flareType,
        });
        ack({ ok: true, flareId: "33333333-3333-4333-8333-333333333333" });
      }),
    };

    const sender = new MobileFlareSender({ getSocket: () => mockSocket });

    // 1. Offline send -> FAILED with generated UUID idempotencyKey.
    const failed = await sender.send("CHAI", { lat: 31.5204, lng: 74.3587 });
    expect(failed.status).toBe("FAILED");
    if (failed.status !== "FAILED") throw new Error("Expected FAILED");
    const firstKey = failed.idempotencyKey;
    expect(firstKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(emittedPayloads).toHaveLength(0);

    // 2. Reconnect and retry -> emits with the EXACT same idempotencyKey!
    connected = true;
    const retried = await sender.retry();
    expect(retried.status).toBe("SENT");
    if (retried.status !== "SENT") throw new Error("Expected SENT");
    expect(retried.idempotencyKey).toBe(firstKey);
    expect(emittedPayloads).toEqual([{ idempotencyKey: firstKey, flareType: "CHAI" }]);
  });

  it("times out unacknowledged flares into FAILED and preserves idempotencyKey on retry", async () => {
    vi.useFakeTimers();
    try {
      let shouldAck = false;
      const seenKeys: string[] = [];

      const mockSocket: FlareSocketLike = {
        connected: true,
        emit: (_event, payload, ack) => {
          seenKeys.push(payload.idempotencyKey);
          if (shouldAck) {
            ack({ ok: true, flareId: "44444444-4444-4444-8444-444444444444" });
          }
        },
      };

      const sender = new MobileFlareSender({
        getSocket: () => mockSocket,
        timeoutMs: 1_000,
      });

      const sendPromise = sender.send("EMERGENCY", { lat: 31.52, lng: 74.35 });
      await vi.advanceTimersByTimeAsync(1_050);
      const timedOut = await sendPromise;
      expect(timedOut.status).toBe("FAILED");

      shouldAck = true;
      const retried = await sender.retry();
      expect(retried.status).toBe("SENT");
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]).toBe(seenKeys[1]);
    } finally {
      vi.useRealTimers();
    }
  });
});
