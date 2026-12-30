import type { Request, RequestHandler, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { ErrorEnvelopeSchema } from "@rastalive/contracts";
import type { TripPolicyConfig } from "../config";

const WINDOW_MS = 60_000;

export interface RateLimitOverrideOptions {
  /** Set false to bypass HTTP rate limiting (for specific tests only). Defaults to true. */
  enabled?: boolean;
  createTripPerMinute?: number;
  createTripPerHour?: number;
  previewOrJoinPerMinute?: number;
  shortCodeLookupPerMinute?: number;
  shortCodeGlobalFailuresPerMinute?: number;
  roomActionPerMinute?: number;
}

export interface TripRateLimiters {
  createTrip: RequestHandler;
  createTripHourly: RequestHandler;
  previewOrJoin: RequestHandler;
  shortCodeGuard: RequestHandler[];
  roomAction: RequestHandler;
  resetAll: () => void;
}

function sendRateLimitedResponse(_req: Request, res: Response, message: string): void {
  const body = ErrorEnvelopeSchema.parse({
    error: {
      code: "RATE_LIMITED",
      message,
    },
  });
  res.status(429).json(body);
}

function hasShortCodeInBody(req: Request): boolean {
  const body = req.body as Record<string, unknown> | undefined;
  return Boolean(body && typeof body["shortCode"] === "string" && body["shortCode"].trim().length > 0);
}

const passThrough: RequestHandler = (_req, _res, next) => next();

/**
 * Per-IP HTTP rate limiters and global short-code brute-force circuit breaker
 * driven strictly from configs/trip_policy.yaml (TRD.md §5).
 *
 * Each createApp() call instantiates isolated in-memory stores so test suites
 * never leak rate-limit counters across servers.
 */
export function createTripRateLimiters(
  policyLimits: TripPolicyConfig["rate_limits"],
  overrides: RateLimitOverrideOptions = {}
): TripRateLimiters {
  if (overrides.enabled === false) {
    return {
      createTrip: passThrough,
      createTripHourly: passThrough,
      previewOrJoin: passThrough,
      shortCodeGuard: [passThrough],
      roomAction: passThrough,
      resetAll: () => undefined,
    };
  }

  const createLimit = overrides.createTripPerMinute ?? policyLimits.create_trip_per_ip_per_minute;
  const joinLimit = overrides.previewOrJoinPerMinute ?? policyLimits.join_trip_per_ip_per_minute;
  const shortCodeLimit =
    overrides.shortCodeLookupPerMinute ?? policyLimits.short_code_lookup_per_ip_per_minute;
  const globalShortCodeFailuresLimit =
    overrides.shortCodeGlobalFailuresPerMinute ??
    policyLimits.short_code_failures_global_per_minute;
  const roomActionLimit =
    overrides.roomActionPerMinute ?? policyLimits.join_trip_per_ip_per_minute * 2;

  const createTrip = rateLimit({
    windowMs: WINDOW_MS,
    limit: createLimit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) =>
      sendRateLimitedResponse(
        req,
        res,
        "Too many trips created from this network. Please wait a minute and try again."
      ),
  });

  const createTripHourly = rateLimit({
    windowMs: 60 * WINDOW_MS,
    limit: overrides.createTripPerHour ?? policyLimits.create_trip_per_ip_per_hour,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) =>
      sendRateLimitedResponse(
        req,
        res,
        "Too many trips created from this network. Please try again later."
      ),
  });

  const previewOrJoin = rateLimit({
    windowMs: WINDOW_MS,
    limit: joinLimit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) =>
      sendRateLimitedResponse(
        req,
        res,
        "Too many join or preview attempts. Please wait a minute and try again."
      ),
  });

  const shortCodePerIp = rateLimit({
    windowMs: WINDOW_MS,
    limit: shortCodeLimit,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => !hasShortCodeInBody(req),
    handler: (req, res) =>
      sendRateLimitedResponse(
        req,
        res,
        "Too many short-code lookups from this network. Please wait a minute."
      ),
  });

  // Global short-code failed-lookup circuit breaker across all IPs (TRD.md §5).
  let globalFailureTimestamps: number[] = [];
  const shortCodeGlobalBreaker: RequestHandler = (req, res, next) => {
    if (!hasShortCodeInBody(req)) {
      next();
      return;
    }

    const now = Date.now();
    const cutoff = now - WINDOW_MS;
    globalFailureTimestamps = globalFailureTimestamps.filter((ts) => ts > cutoff);

    if (globalFailureTimestamps.length >= globalShortCodeFailuresLimit) {
      sendRateLimitedResponse(
        req,
        res,
        "Short-code lookups are temporarily throttled due to high failed attempts. Use an invite link instead."
      );
      return;
    }

    res.on("finish", () => {
      if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 404) {
        globalFailureTimestamps.push(Date.now());
      }
    });

    next();
  };

  const roomAction = rateLimit({
    windowMs: WINDOW_MS,
    limit: roomActionLimit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) =>
      sendRateLimitedResponse(
        req,
        res,
        "Too many trip room requests from this network. Please slow down briefly."
      ),
  });

  return {
    createTrip,
    createTripHourly,
    previewOrJoin,
    shortCodeGuard: [shortCodeGlobalBreaker, shortCodePerIp],
    roomAction,
    resetAll: () => {
      globalFailureTimestamps = [];
    },
  };
}
