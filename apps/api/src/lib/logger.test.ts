import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger, REDACTED_VALUE } from "./logger";

function createMemoryLogCapture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const testLogger = createLogger({ level: "debug", destination: stream });
  return { lines, testLogger };
}

describe("Redacted structured pino logger (T1.8)", () => {
  it("redacts Authorization headers, coordinates, invite/session tokens, shortCode, and DB URLs", () => {
    const { lines, testLogger } = createMemoryLogCapture();

    const secretJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signatureSecret999";
    const secretInviteToken = "RawInviteToken192BitSecretAbCdEfGhIjKlMnOpQr";
    const secretSessionToken = "SessionSecretTokenValueXYZ123456";
    const secretShortCode = "K7M4P9";
    const secretDbUrl = "postgresql://postgres.abc:SuperSecretPass@aws-1-ap-southeast-1.pooler.supabase.com:5432/postgres";
    const rawLat = 31.520412;
    const rawLng = 74.358741;
    const deepLat = 33.684421;
    const deepLng = 73.047918;

    testLogger.info(
      {
        roomId: "11111111-1111-4111-8111-111111111111",
        req: {
          headers: {
            authorization: `Bearer ${secretJwt}`,
            cookie: "sid=secretCookieValue",
          },
        },
        headers: {
          authorization: `Bearer ${secretJwt}`,
        },
        lat: rawLat,
        lng: rawLng,
        inviteToken: secretInviteToken,
        sessionToken: secretSessionToken,
        shortCode: secretShortCode,
        password: "MyDbPassword123",
        databaseUrl: secretDbUrl,
        deep: {
          nested: {
            location: {
              latitude: deepLat,
              longitude: deepLng,
            },
            token: "NestedTokenSecretValue",
            inviteUrl: `https://dekhorasta.vercel.app/join#t=${secretInviteToken}`,
          },
        },
      },
      `Request with Bearer ${secretJwt} and ${secretDbUrl} and /join#t=${secretInviteToken}`
    );

    expect(lines.length).toBe(1);
    const rawOutput = lines[0] ?? "";

    // Zero plaintext secrets or raw coordinates may appear anywhere in serialized output.
    const forbiddenSubstrings = [
      secretJwt,
      secretInviteToken,
      secretSessionToken,
      secretShortCode,
      secretDbUrl,
      "SuperSecretPass",
      "MyDbPassword123",
      "secretCookieValue",
      "NestedTokenSecretValue",
      String(rawLat),
      String(rawLng),
      String(deepLat),
      String(deepLng),
    ];

    for (const forbidden of forbiddenSubstrings) {
      expect(rawOutput).not.toContain(forbidden);
    }

    const parsed = JSON.parse(rawOutput) as Record<string, unknown>;
    expect(parsed["roomId"]).toBe("11111111-1111-4111-8111-111111111111");
    expect(parsed["lat"]).toBe(REDACTED_VALUE);
    expect(parsed["lng"]).toBe(REDACTED_VALUE);
    expect(parsed["inviteToken"]).toBe(REDACTED_VALUE);
    expect(parsed["sessionToken"]).toBe(REDACTED_VALUE);
    expect(parsed["shortCode"]).toBe(REDACTED_VALUE);
    expect(parsed["password"]).toBe(REDACTED_VALUE);
    expect(parsed["databaseUrl"]).toBe(REDACTED_VALUE);

    const reqObj = parsed["req"] as { headers: { authorization: string; cookie: string } };
    expect(reqObj.headers.authorization).toBe(REDACTED_VALUE);
    expect(reqObj.headers.cookie).toBe(REDACTED_VALUE);

    const deepObj = parsed["deep"] as {
      nested: {
        location: { latitude: string; longitude: string };
        token: string;
        inviteUrl: string;
      };
    };
    expect(deepObj.nested.location.latitude).toBe(REDACTED_VALUE);
    expect(deepObj.nested.location.longitude).toBe(REDACTED_VALUE);
    expect(deepObj.nested.token).toBe(REDACTED_VALUE);
    expect(deepObj.nested.inviteUrl).toBe(REDACTED_VALUE);
  });

  it("preserves safe operational metadata while redacting Error messages containing secrets", () => {
    const { lines, testLogger } = createMemoryLogCapture();

    testLogger.error(
      {
        event: "db_error",
        err: new Error("Failed connecting to postgresql://user:topsecret@host:5432/db"),
      },
      "Database check failed"
    );

    const rawOutput = lines[0] ?? "";
    expect(rawOutput).not.toContain("topsecret");
    expect(rawOutput).not.toContain("postgresql://");

    const parsed = JSON.parse(rawOutput) as { event: string; msg: string; err: { message: string } };
    expect(parsed.event).toBe("db_error");
    expect(parsed.msg).toBe("Database check failed");
    expect(parsed.err.message).toContain(REDACTED_VALUE);
  });

  it("redacts Web Push endpoints, p256dh/auth keys, Expo push tokens, and VAPID private keys (T2.5)", () => {
    const { lines, testLogger } = createMemoryLogCapture();

    const secretEndpoint = "https://fcm.googleapis.com/fcm/send/super-secret-subscription-id-999";
    const secretP256dh = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";
    const secretAuth = "tBHItJI5svbpez7KI4CCXg";
    const secretExpoToken = "ExponentPushToken[secretDeviceTokenXYZ123]";
    const secretVapidPrivate = "vapid-private-secret-key-0123456789abcdef";

    testLogger.info(
      {
        event: "push_test",
        endpoint: secretEndpoint,
        keys: {
          p256dh: secretP256dh,
          auth: secretAuth,
        },
        authSecret: secretAuth,
        expoPushToken: secretExpoToken,
        vapidPrivateKey: secretVapidPrivate,
      },
      `Dispatching push to ${secretExpoToken}`
    );

    expect(lines.length).toBe(1);
    const rawOutput = lines[0] ?? "";

    for (const secret of [
      secretEndpoint,
      secretP256dh,
      secretAuth,
      secretExpoToken,
      secretVapidPrivate,
    ]) {
      expect(rawOutput).not.toContain(secret);
    }

    const parsed = JSON.parse(rawOutput) as {
      endpoint: string;
      keys: { p256dh: string; auth: string };
      authSecret: string;
      expoPushToken: string;
      vapidPrivateKey: string;
      msg: string;
    };
    expect(parsed.endpoint).toBe(REDACTED_VALUE);
    expect(parsed.keys.p256dh).toBe(REDACTED_VALUE);
    expect(parsed.keys.auth).toBe(REDACTED_VALUE);
    expect(parsed.authSecret).toBe(REDACTED_VALUE);
    expect(parsed.expoPushToken).toBe(REDACTED_VALUE);
    expect(parsed.vapidPrivateKey).toBe(REDACTED_VALUE);
    expect(parsed.msg).toContain(REDACTED_VALUE);
  });
});
