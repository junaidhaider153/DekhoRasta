import http from "node:http";
import type { AddressInfo } from "node:net";
import { ErrorEnvelopeSchema } from "@rastalive/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, normalizeOrigin } from "./app";
import { loadAppConfig, loadEnvConfig } from "./config";
import type { PrismaClient } from "./generated/prisma/client";

describe("@rastalive/api health and contract scaffold", () => {
  let server: http.Server;
  let baseUrl: string;
  let mockReady = true;
  let mockShouldThrow = false;

  beforeAll(async () => {
    const app = createApp({
      corsOrigin: "https://rastalive.vercel.app/",
      checkReadiness: async () => {
        if (mockShouldThrow) {
          throw new Error("postgresql://secret:password@host/db connection refused");
        }
        return { ready: mockReady, postgis: mockReady };
      },
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("responds 200 on GET /health/live", async () => {
    const res = await fetch(`${baseUrl}/health/live`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; service: string; serverTime: string };
    expect(body.status).toBe("ok");
    expect(body.service).toBe("rastalive-api");
    expect(Number.isNaN(Date.parse(body.serverTime))).toBe(false);
  });

  it("responds 200 on GET /health/ready when DB + PostGIS are healthy and 503 without leaking secrets when unreachable", async () => {
    mockReady = true;
    mockShouldThrow = false;
    const okRes = await fetch(`${baseUrl}/health/ready`);
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { status: string; database: string; postgis: string };
    expect(okBody.status).toBe("ready");
    expect(okBody.database).toBe("ok");
    expect(okBody.postgis).toBe("ok");

    mockReady = false;
    const downRes = await fetch(`${baseUrl}/health/ready`);
    expect(downRes.status).toBe(503);
    const downText = await downRes.text();
    expect(downText).toContain("unavailable");

    mockShouldThrow = true;
    const throwRes = await fetch(`${baseUrl}/health/ready`);
    expect(throwRes.status).toBe(503);
    const throwText = await throwRes.text();
    expect(throwText).not.toContain("postgresql://");
    expect(throwText).not.toContain("secret");
    expect(throwText).not.toContain("password");
    mockShouldThrow = false;
  });

  it("returns a valid @rastalive/contracts error envelope on unknown routes", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    expect(res.status).toBe(404);
    const parsed = ErrorEnvelopeSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
  });

  it("normalizes trailing slashes in CORS_ORIGIN and locks CORS to exact origin", async () => {
    expect(normalizeOrigin("https://rastalive.vercel.app///")).toBe("https://rastalive.vercel.app");

    const allowedRes = await fetch(`${baseUrl}/health/live`, {
      headers: { Origin: "https://rastalive.vercel.app" },
    });
    expect(allowedRes.headers.get("access-control-allow-origin")).toBe(
      "https://rastalive.vercel.app"
    );

    const blockedRes = await fetch(`${baseUrl}/health/live`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(blockedRes.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("sets helmet HTTP security headers on responses while preserving CORS", async () => {
    const res = await fetch(`${baseUrl}/health/live`, {
      headers: { Origin: "https://rastalive.vercel.app" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-powered-by")).toBeNull();
    expect(res.headers.get("access-control-allow-origin")).toBe("https://rastalive.vercel.app");
  });

  it("enforces per-IP HTTP rate limits and global short-code circuit breaker with ErrorEnvelopeSchema 429", async () => {
    const testConfig = loadAppConfig({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/rastalive",
      SESSION_JWT_SECRET: "a".repeat(48),
      INVITE_HMAC_SECRET: "b".repeat(48),
      CORS_ORIGIN: "https://dekhorasta.vercel.app",
      PUBLIC_WEB_URL: "https://dekhorasta.vercel.app",
      NODE_ENV: "test",
    });

    // Stub Prisma client that returns null for short-code lookup so preview returns 404 (failed lookup).
    const mockPrisma = {
      tripRoom: {
        findFirst: async () => null,
      },
    } as unknown as PrismaClient;

    const limitedApp = createApp({
      corsOrigin: testConfig.env.corsOrigin,
      config: testConfig,
      getPrisma: () => mockPrisma,
      rateLimits: {
        createTripPerMinute: 2,
        previewOrJoinPerMinute: 10,
        shortCodeLookupPerMinute: 10,
        shortCodeGlobalFailuresPerMinute: 2,
      },
    });

    const limitedServer = http.createServer(limitedApp);
    await new Promise<void>((resolve) => {
      limitedServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = limitedServer.address() as AddressInfo;
    const limitedUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Per-IP create limit (max 2/min): 1st & 2nd pass limiter (400 validation), 3rd returns 429 RATE_LIMITED.
      const create1 = await fetch(`${limitedUrl}/api/v1/trips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(create1.status).toBe(400);

      const create2 = await fetch(`${limitedUrl}/api/v1/trips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(create2.status).toBe(400);

      const create3 = await fetch(`${limitedUrl}/api/v1/trips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(create3.status).toBe(429);
      const create3Envelope = ErrorEnvelopeSchema.parse(await create3.json());
      expect(create3Envelope.error.code).toBe("RATE_LIMITED");

      // 2. Global short-code failure circuit breaker (max 2 failures/min across IPs).
      const sc1 = await fetch(`${limitedUrl}/api/v1/trips/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.10" },
        body: JSON.stringify({ shortCode: "K7M4P9" }),
      });
      expect(sc1.status).toBe(404);

      const sc2 = await fetch(`${limitedUrl}/api/v1/trips/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.11" },
        body: JSON.stringify({ shortCode: "K7M4P8" }),
      });
      expect(sc2.status).toBe(404);

      // Even from a third distinct IP, the global short-code circuit breaker trips cleanly with 429.
      const sc3 = await fetch(`${limitedUrl}/api/v1/trips/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.12" },
        body: JSON.stringify({ shortCode: "K7M4P7" }),
      });
      expect(sc3.status).toBe(429);
      const sc3Envelope = ErrorEnvelopeSchema.parse(await sc3.json());
      expect(sc3Envelope.error.code).toBe("RATE_LIMITED");
    } finally {
      await new Promise<void>((resolve, reject) => {
        limitedServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("resolves the real client IP through a 2-hop proxy chain and blocks X-Forwarded-For spoofing (DR-11)", async () => {
    const baseEnv = {
      DATABASE_URL: "postgresql://user:pass@localhost:5432/rastalive",
      SESSION_JWT_SECRET: "a".repeat(48),
      INVITE_HMAC_SECRET: "b".repeat(48),
      CORS_ORIGIN: "https://dekhorasta.vercel.app",
      PUBLIC_WEB_URL: "https://dekhorasta.vercel.app",
      NODE_ENV: "test",
    };

    expect(loadEnvConfig(baseEnv).trustProxyHops).toBe(1);
    expect(loadEnvConfig({ ...baseEnv, TRUST_PROXY_HOPS: "2" }).trustProxyHops).toBe(2);
    expect(loadEnvConfig({ ...baseEnv, TRUST_PROXY_HOPS: "0" }).trustProxyHops).toBe(0);
    expect(() => loadEnvConfig({ ...baseEnv, TRUST_PROXY_HOPS: "true" })).toThrow();
    expect(() => loadEnvConfig({ ...baseEnv, TRUST_PROXY_HOPS: "-1" })).toThrow();
    expect(() => loadEnvConfig({ ...baseEnv, TRUST_PROXY_HOPS: "6" })).toThrow();

    const twoHopConfig = loadAppConfig({ ...baseEnv, TRUST_PROXY_HOPS: "2" });
    const twoHopApp = createApp({
      corsOrigin: twoHopConfig.env.corsOrigin,
      config: twoHopConfig,
      rateLimits: {
        createTripPerMinute: 1,
        createTripPerHour: 10,
      },
    });
    expect(twoHopApp.get("trust proxy")).toBe(2);

    const twoHopServer = http.createServer(twoHopApp);
    await new Promise<void>((resolve) => {
      twoHopServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = twoHopServer.address() as AddressInfo;

    try {
      // Confirm temporary /health/proxy-check route is removed.
      const removedRes = await fetch(`http://127.0.0.1:${addr.port}/health/proxy-check`);
      expect(removedRes.status).toBe(404);

      // Hop 0 = socket (Render LB), Hop 1 = rightmost XFF (Cloudflare edge), client = 2nd from right.
      // 1st request for real client 198.51.100.42 passes limiter (400 validation).
      const r1 = await fetch(`http://127.0.0.1:${addr.port}/api/v1/trips`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.1, 198.51.100.42, 172.68.10.5",
        },
        body: JSON.stringify({}),
      });
      expect(r1.status).toBe(400);

      // 2nd request with a SPOOFED leftmost IP and different Cloudflare edge IP but SAME real client
      // must hit the SAME rate-limit bucket (429) — proves spoofing leftmost XFF cannot bypass limits.
      const r2 = await fetch(`http://127.0.0.1:${addr.port}/api/v1/trips`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.99, 198.51.100.42, 172.68.10.99",
        },
        body: JSON.stringify({}),
      });
      expect(r2.status).toBe(429);

      // 3rd request from a DIFFERENT real client (198.51.100.77) behind the SAME Cloudflare edge IP
      // (172.68.10.5) must get its own bucket (400, NOT 429) — proves users aren't collapsed onto CF IP.
      const r3 = await fetch(`http://127.0.0.1:${addr.port}/api/v1/trips`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.1, 198.51.100.77, 172.68.10.5",
        },
        body: JSON.stringify({}),
      });
      expect(r3.status).toBe(400);
    } finally {
      await new Promise<void>((resolve, reject) => {
        twoHopServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
