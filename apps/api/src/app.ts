import cors from "cors";
import express from "express";
import { ErrorEnvelopeSchema } from "@rastalive/contracts";

export interface CreateAppOptions {
  corsOrigin: string;
}

export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

export function createApp(options: CreateAppOptions): express.Express {
  const app = express();
  const normalizedOrigin = normalizeOrigin(options.corsOrigin);

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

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

  app.use((_req, res) => {
    const body = ErrorEnvelopeSchema.parse({
      error: {
        code: "TRIP_NOT_FOUND",
        message: "Route not found.",
      },
    });
    res.status(404).json(body);
  });

  return app;
}
