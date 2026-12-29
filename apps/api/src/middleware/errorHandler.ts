import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { ErrorEnvelopeSchema, type ErrorCodeSchema } from "@rastalive/contracts";
import type { z } from "zod";
import { logger } from "../lib/logger";

export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export class AppError extends Error {
  public readonly status: number;
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    const payload = ErrorEnvelopeSchema.parse({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    });
    res.status(err.status).json(payload);
    return;
  }

  if (err instanceof ZodError) {
    const payload = ErrorEnvelopeSchema.parse({
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed.",
        details: {
          issues: err.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
      },
    });
    res.status(400).json(payload);
    return;
  }

  // Log sanitized error metadata only (never headers, body, coordinates, or secrets).
  logger.error(
    {
      event: "unhandled_http_error",
      errorName: err instanceof Error ? err.name : "UnknownError",
    },
    "Unhandled HTTP error"
  );

  // Never leak stack traces, SQL errors, coordinates, or secrets in HTTP responses.
  const payload = ErrorEnvelopeSchema.parse({
    error: {
      code: "INTERNAL_ERROR",
      message: "Internal server error.",
    },
  });
  res.status(500).json(payload);
};
