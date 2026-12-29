import type { GuideWaypointDto } from "@rastalive/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_GUIDE_PIN_LABEL_LENGTH,
  buildGuidePinMapsUrl,
  canRoleManageGuidePins,
  createPendingGuidePinAttempt,
  filterActiveGuidePins,
  formatPinRemainingTime,
  sendDurableGuidePin,
  validateGuidePinLabel,
  type GuidePinAckSocketLike,
} from "./guidePinHelpers";

describe("GUIDE_ME role gating & label validation (T1.11)", () => {
  it("allows only GUIDE and CREATOR in GUIDE_ME rooms to manage pins", () => {
    expect(canRoleManageGuidePins("GUIDE_ME", "GUIDE")).toBe(true);
    expect(canRoleManageGuidePins("GUIDE_ME", "CREATOR")).toBe(true);
    expect(canRoleManageGuidePins("GUIDE_ME", "TRAVELER")).toBe(false);
    expect(canRoleManageGuidePins("GUIDE_ME", "VIEWER")).toBe(false);
    expect(canRoleManageGuidePins("CONVOY", "CREATOR")).toBe(false);
    expect(canRoleManageGuidePins("CONVOY", "GUIDE")).toBe(false);
    expect(canRoleManageGuidePins(undefined, "GUIDE")).toBe(false);
  });

  it("enforces 1..40 character trimmed Guide pin labels", () => {
    expect(validateGuidePinLabel("   ")).toMatchObject({ valid: false });
    expect(validateGuidePinLabel("  Turn left at gate  ")).toEqual({
      valid: true,
      label: "Turn left at gate",
    });
    expect(validateGuidePinLabel("A".repeat(MAX_GUIDE_PIN_LABEL_LENGTH))).toMatchObject({
      valid: true,
    });
    expect(validateGuidePinLabel("A".repeat(MAX_GUIDE_PIN_LABEL_LENGTH + 1))).toMatchObject({
      valid: false,
    });
  });
});

describe("filterActiveGuidePins, countdown formatting, and Google Maps deep-link", () => {
  const baseNow = Date.parse("2026-12-29T12:00:00.000Z");

  const makePin = (overrides: Partial<GuideWaypointDto>): GuideWaypointDto => ({
    id: "11111111-1111-4111-8111-111111111111",
    roomId: "22222222-2222-4222-8222-222222222222",
    createdById: "33333333-3333-4333-8333-333333333333",
    label: "Turn left",
    lat: 31.5204,
    lng: 74.3587,
    active: true,
    createdAt: new Date(baseNow - 60_000).toISOString(),
    expiresAt: new Date(baseNow + 29 * 60_000).toISOString(),
    ...overrides,
  });

  it("auto-filters expired and inactive pins using serverOffsetMs and keeps chronological order", () => {
    const pins: GuideWaypointDto[] = [
      makePin({
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        label: "Second Pin",
        createdAt: new Date(baseNow - 10_000).toISOString(),
        expiresAt: new Date(baseNow + 20 * 60_000).toISOString(),
      }),
      makePin({
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        label: "First Pin",
        createdAt: new Date(baseNow - 50_000).toISOString(),
        expiresAt: new Date(baseNow + 10 * 60_000).toISOString(),
      }),
      makePin({
        id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        label: "Expired Pin",
        expiresAt: new Date(baseNow - 5_000).toISOString(),
      }),
      makePin({
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        label: "Cleared Pin",
        active: false,
      }),
    ];

    const active = filterActiveGuidePins(pins, baseNow, 0);
    expect(active.map((p) => p.label)).toEqual(["First Pin", "Second Pin"]);

    // Advance UI tick past First Pin expiry -> auto-expires cleanly.
    const later = filterActiveGuidePins(pins, baseNow + 11 * 60_000, 0);
    expect(later.map((p) => p.label)).toEqual(["Second Pin"]);
  });

  it("formats 30-min pin countdowns and Google Maps directions deep link", () => {
    expect(formatPinRemainingTime(new Date(baseNow + 29 * 60_000).toISOString(), baseNow, 0)).toBe(
      "29m left"
    );
    expect(formatPinRemainingTime(new Date(baseNow + 30_000).toISOString(), baseNow, 0)).toBe(
      "<1m left"
    );
    expect(formatPinRemainingTime(new Date(baseNow - 1_000).toISOString(), baseNow, 0)).toBe(
      "Expired"
    );

    expect(buildGuidePinMapsUrl({ lat: 31.5204, lng: 74.3587 })).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=31.520400%2C74.358700"
    );
  });
});

describe("sendDurableGuidePin offline/retry idempotencyKey reuse", () => {
  it("fails cleanly when offline and reuses the exact same idempotencyKey on Retry", async () => {
    const attempt = createPendingGuidePinAttempt({
      label: "Park by blue gate",
      lat: 31.521,
      lng: 74.359,
    });

    // 1. Offline send returns failure while caller keeps attempt.idempotencyKey.
    const offlineSocket: GuidePinAckSocketLike = {
      connected: false,
      emit: vi.fn(),
    };
    const first = await sendDurableGuidePin(offlineSocket, attempt);
    expect(first.ok).toBe(false);
    expect(offlineSocket.emit).not.toHaveBeenCalled();

    // 2. Retry after reconnect sends the exact same idempotencyKey and succeeds.
    const seenKeys: string[] = [];
    const onlineSocket: GuidePinAckSocketLike = {
      connected: true,
      emit: (_event, payload, ack) => {
        seenKeys.push(payload.idempotencyKey);
        ack({ ok: true, pinId: "99999999-9999-4999-8999-999999999999" });
      },
    };
    const retry = await sendDurableGuidePin(onlineSocket, attempt);
    expect(retry).toEqual({ ok: true, pinId: "99999999-9999-4999-8999-999999999999" });
    expect(seenKeys).toEqual([attempt.idempotencyKey]);
  });

  it("maps PIN_LIMIT_REACHED ack error to clear 3-pin cap guidance", async () => {
    const attempt = createPendingGuidePinAttempt({
      label: "4th Pin",
      lat: 31.521,
      lng: 74.359,
    });
    const capSocket: GuidePinAckSocketLike = {
      connected: true,
      emit: (_event, _payload, ack) => {
        ack({ ok: false, error: "PIN_LIMIT_REACHED" });
      },
    };
    const res = await sendDurableGuidePin(capSocket, attempt);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("Maximum 3 active pins reached");
    }
  });
});
