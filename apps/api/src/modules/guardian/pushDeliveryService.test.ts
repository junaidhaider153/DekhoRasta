import crypto from "node:crypto";
import {
  DeletePushSubscriptionBodySchema,
  RegisterPushSubscriptionBodySchema,
} from "@rastalive/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  LivePushDeliveryAdapter,
  buildAdvisoryPushPayload,
  encryptWebPushPayload,
  signVapidJwt,
} from "./pushDeliveryService";

function generateTestP256Base64UrlPair() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey().toString("base64url"),
    privateKey: ecdh.getPrivateKey().toString("base64url"),
  };
}

describe("Guardian push delivery unit tests (T2.5)", () => {
  describe("Push subscription contract schemas", () => {
    it("accepts valid HTTPS WEB_PUSH and valid EXPO_PUSH payloads", () => {
      const web = RegisterPushSubscriptionBodySchema.parse({
        channel: "WEB_PUSH",
        endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
        keys: {
          p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
          auth: "tBHItJI5svbpez7KI4CCXg",
        },
      });
      expect(web.channel).toBe("WEB_PUSH");

      const expo = RegisterPushSubscriptionBodySchema.parse({
        channel: "EXPO_PUSH",
        expoPushToken: "ExponentPushToken[abc123XYZ_-987654]",
      });
      expect(expo.channel).toBe("EXPO_PUSH");

      expect(DeletePushSubscriptionBodySchema.parse({})).toEqual({});
    });

    it("rejects non-HTTPS Web Push endpoints and malformed Expo push tokens", () => {
      expect(
        RegisterPushSubscriptionBodySchema.safeParse({
          channel: "WEB_PUSH",
          endpoint: "http://insecure.example.com/push",
          keys: {
            p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        }).success
      ).toBe(false);

      expect(
        RegisterPushSubscriptionBodySchema.safeParse({
          channel: "EXPO_PUSH",
          expoPushToken: "not-an-expo-token-at-all",
        }).success
      ).toBe(false);
    });
  });

  describe("buildAdvisoryPushPayload (privacy & calm advisory wording)", () => {
    it("contains calm advisory copy only and zero raw coordinates or secrets", () => {
      const roomId = crypto.randomUUID();
      const alertId = crypto.randomUUID();
      const participantId = crypto.randomUUID();

      const payload = buildAdvisoryPushPayload({
        roomId,
        roomStateVersion: 3,
        serverTimestamp: new Date().toISOString(),
        alert: {
          id: alertId,
          roomId,
          participantId,
          alertType: "OFF_ROUTE",
          status: "OPEN",
          advisoryMessage: "Traveler appears off the planned route — check in with traveler.",
          createdAt: new Date().toISOString(),
        },
      });

      const serialized = JSON.stringify(payload);
      expect(payload.title).toContain("DekhoRasta");
      expect(payload.body.toLowerCase()).toContain("check in");
      expect(payload.data).toEqual({
        type: "SAFETY_ALERT",
        roomId,
        alertId,
        alertType: "OFF_ROUTE",
        url: `/trip/${roomId}`,
      });
      expect(serialized).not.toContain("lat");
      expect(serialized).not.toContain("lng");
      expect(serialized).not.toContain("#t=");
    });
  });

  describe("VAPID ES256 JWT signing & RFC 8291 aes128gcm encryption", () => {
    it("signs a valid ES256 VAPID JWT and encrypts Web Push payload without plaintext leakage", () => {
      const vapid = generateTestP256Base64UrlPair();
      const ua = generateTestP256Base64UrlPair();
      const authSecret = crypto.randomBytes(16).toString("base64url");

      const jwt = signVapidJwt({
        endpoint: "https://fcm.googleapis.com/fcm/send/example-token",
        vapidPublicKey: vapid.publicKey,
        vapidPrivateKey: vapid.privateKey,
        vapidSubject: "mailto:alerts@dekhorasta.app",
      });
      const parts = jwt.split(".");
      expect(parts).toHaveLength(3);
      const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
        aud: string;
        sub: string;
        exp: number;
      };
      expect(claims.aud).toBe("https://fcm.googleapis.com");
      expect(claims.sub).toBe("mailto:alerts@dekhorasta.app");

      const secretPhrase = "SensitiveAdvisoryCheckInPayload";
      const encrypted = encryptWebPushPayload({
        payloadJson: JSON.stringify({ title: secretPhrase }),
        p256dh: ua.publicKey,
        authSecret,
      });

      // Header is 16 (salt) + 4 (rs) + 1 (idlen=65) + 65 (asPublic) = 86 bytes, followed by ciphertext + 16-byte tag.
      expect(encrypted.length).toBeGreaterThan(86 + 16);
      expect(encrypted.readUInt32BE(16)).toBe(4096);
      expect(encrypted.readUInt8(20)).toBe(65);
      expect(encrypted.toString("utf8")).not.toContain(secretPhrase);
    });
  });

  describe("LivePushDeliveryAdapter resilience & stale detection", () => {
    it("degrades gracefully with zero network calls when VAPID keys are unset", async () => {
      const mockFetch = vi.fn();
      const adapter = new LivePushDeliveryAdapter({
        vapidPublicKey: null,
        vapidPrivateKey: null,
        vapidSubject: null,
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const res = await adapter.sendWebPush(
        {
          subscriptionId: crypto.randomUUID(),
          endpoint: "https://fcm.googleapis.com/fcm/send/test",
          p256dh: generateTestP256Base64UrlPair().publicKey,
          authSecret: crypto.randomBytes(16).toString("base64url"),
        },
        {
          title: "DekhoRasta · Check-In",
          body: "Check in with traveler.",
          data: {
            type: "SAFETY_ALERT",
            roomId: crypto.randomUUID(),
            alertId: crypto.randomUUID(),
            alertType: "SIGNAL_LOST",
            url: "/",
          },
        }
      );

      expect(res).toEqual({ ok: false, skipped: true });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("marks HTTP 410 Web Push and DeviceNotRegistered Expo responses as stale", async () => {
      const vapid = generateTestP256Base64UrlPair();
      const ua = generateTestP256Base64UrlPair();
      const authSecret = crypto.randomBytes(16).toString("base64url");

      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status: 410 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: { status: "error", details: { error: "DeviceNotRegistered" } },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );

      const adapter = new LivePushDeliveryAdapter({
        vapidPublicKey: vapid.publicKey,
        vapidPrivateKey: vapid.privateKey,
        vapidSubject: "mailto:alerts@dekhorasta.app",
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const payload = {
        title: "DekhoRasta · Low Battery Advisory",
        body: "Traveler's phone battery is low — check in with traveler.",
        data: {
          type: "SAFETY_ALERT" as const,
          roomId: crypto.randomUUID(),
          alertId: crypto.randomUUID(),
          alertType: "LOW_BATTERY" as const,
          url: "/",
        },
      };

      const webRes = await adapter.sendWebPush(
        {
          subscriptionId: crypto.randomUUID(),
          endpoint: "https://fcm.googleapis.com/fcm/send/expired-sub",
          p256dh: ua.publicKey,
          authSecret,
        },
        payload
      );
      expect(webRes).toEqual({ ok: false, stale: true, statusCode: 410 });

      const expoRes = await adapter.sendExpoPush(
        {
          subscriptionId: crypto.randomUUID(),
          expoPushToken: "ExponentPushToken[staleDevice001]",
        },
        payload
      );
      expect(expoRes).toEqual({ ok: false, stale: true, statusCode: 200 });
    });
  });
});
