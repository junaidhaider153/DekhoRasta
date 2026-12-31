import cors from "cors";
import express from "express";
import helmet from "helmet";
import { ErrorEnvelopeSchema } from "@rastalive/contracts";
import type { AppConfig } from "./config";
import {
  checkDatabaseReadiness,
  getPrismaClient,
  type DatabaseReadinessResult,
} from "./db/prisma";
import type { PrismaClient } from "./generated/prisma/client";
import { errorHandler } from "./middleware/errorHandler";
import type { RateLimitOverrideOptions } from "./middleware/rateLimiters";
import type { PushDeliveryAdapter } from "./modules/guardian/pushDeliveryService";
import type { PurgeRoomNotifier } from "./modules/trip-room/purgeRoom";
import { createTripRoomRouter } from "./modules/trip-room/tripRoomRoutes";

export interface CreateAppOptions {
  corsOrigin: string;
  trustProxyHops?: number;
  checkReadiness?: () => Promise<DatabaseReadinessResult>;
  config?: AppConfig;
  getPrisma?: () => PrismaClient;
  getPurgeNotifier?: () => PurgeRoomNotifier | null;
  pushAdapter?: PushDeliveryAdapter;
  rateLimits?: RateLimitOverrideOptions;
}

export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

export function createApp(options: CreateAppOptions): express.Express {
  const app = express();
  const normalizedOrigin = normalizeOrigin(options.corsOrigin);
  const readinessProbe = options.checkReadiness ?? checkDatabaseReadiness;

  const trustProxyHops = options.trustProxyHops ?? options.config?.env.trustProxyHops ?? 1;
  app.set("trust proxy", trustProxyHops);
  app.disable("x-powered-by");

  app.use(
    helmet({
      // Allow cross-origin API JSON responses from the Vercel web frontend while keeping strict defaults.
      crossOriginResourcePolicy: { policy: "cross-origin" },
    })
  );

  app.use(
    cors({
      origin: [normalizedOrigin],
      credentials: false,
    })
  );
  app.use(express.json({ limit: "16kb" }));

  app.get("/health/live", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "rastalive-api",
      serverTime: new Date().toISOString(),
    });
  });

  // Temporary DR-11 live verification probe — remove once Render proxy hop count is confirmed.
  app.get("/health/proxy-check", (req, res) => {
    res.status(200).json({
      resolvedIp: req.ip ?? null,
      forwardedCount: req.ips.length,
      hasCfConnectingIp: Boolean(req.headers["cf-connecting-ip"]),
    });
  });

  app.get("/health/ready", async (_req, res) => {
    try {
      const result = await readinessProbe();
      if (result.ready && result.postgis) {
        res.status(200).json({
          status: "ready",
          service: "rastalive-api",
          database: "ok",
          postgis: "ok",
          serverTime: new Date().toISOString(),
        });
        return;
      }
    } catch {
      // Never leak connection strings or raw SQL errors in readiness responses.
    }

    res.status(503).json({
      status: "unavailable",
      service: "rastalive-api",
      database: "unavailable",
      serverTime: new Date().toISOString(),
    });
  });

  if (options.config) {
    app.use(
      "/api/v1",
      createTripRoomRouter({
        config: options.config,
        getPrisma: options.getPrisma ?? getPrismaClient,
        getPurgeNotifier: options.getPurgeNotifier,
        pushAdapter: options.pushAdapter,
        rateLimits: options.rateLimits,
      })
    );
  }

  app.use((_req, res) => {
    const body = ErrorEnvelopeSchema.parse({
      error: {
        code: "TRIP_NOT_FOUND",
        message: "Route not found.",
      },
    });
    res.status(404).json(body);
  });

  app.use(errorHandler);

  return app;
}
