import http from "node:http";
import type { AddressInfo } from "node:net";
import { ErrorEnvelopeSchema } from "@rastalive/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, normalizeOrigin } from "./app";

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
});
