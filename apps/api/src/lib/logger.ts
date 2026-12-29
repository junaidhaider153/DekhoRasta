import pino, { type DestinationStream, type Logger } from "pino";

export const REDACTED_VALUE = "[Redacted]";

/**
 * Explicit pino redaction paths covering auth headers, raw GPS coordinates,
 * cryptographic tokens, short codes, and database credentials (ADR-006/007).
 */
export const REDACTED_PATHS: readonly string[] = [
  "authorization",
  "cookie",
  "req.headers.authorization",
  "req.headers.cookie",
  "headers.authorization",
  "headers.cookie",
  "lat",
  "lng",
  "latitude",
  "longitude",
  "token",
  "inviteToken",
  "sessionToken",
  "shortCode",
  "password",
  "databaseUrl",
  "inviteUrl",
  "secret",
  "endpoint",
  "p256dh",
  "auth",
  "authSecret",
  "expoPushToken",
  "vapidPrivateKey",
  "*.lat",
  "*.lng",
  "*.latitude",
  "*.longitude",
  "*.token",
  "*.inviteToken",
  "*.sessionToken",
  "*.shortCode",
  "*.password",
  "*.databaseUrl",
  "*.inviteUrl",
  "*.secret",
  "*.endpoint",
  "*.p256dh",
  "*.auth",
  "*.authSecret",
  "*.expoPushToken",
  "*.vapidPrivateKey",
  "*.authorization",
  "*.cookie",
  "*.*.lat",
  "*.*.lng",
  "*.*.latitude",
  "*.*.longitude",
  "*.*.token",
  "*.*.inviteToken",
  "*.*.sessionToken",
  "*.*.shortCode",
  "*.*.password",
  "*.*.databaseUrl",
  "*.*.inviteUrl",
  "*.*.secret",
  "*.*.endpoint",
  "*.*.p256dh",
  "*.*.auth",
  "*.*.authSecret",
  "*.*.expoPushToken",
  "*.*.vapidPrivateKey",
  "*.*.authorization",
  "*.*.cookie",
];

const SENSITIVE_KEY_PATTERN =
  /^(authorization|cookie|lat|lng|latitude|longitude|token|invitetoken|sessiontoken|shortcode|short_code|password|databaseurl|database_url|inviteurl|invite_url|secret|session_jwt_secret|invite_hmac_secret|endpoint|p256dh|auth|authsecret|auth_secret|expopushtoken|expo_push_token|vapidprivatekey|vapid_private_key)$/i;

const SENSITIVE_STRING_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /\bpostgres(?:ql)?:\/\/[^\s"'`]+/gi,
  /#[tc]=[A-Za-z0-9\-_]+/gi,
  /\bExpo(?:nent)?PushToken\[[A-Za-z0-9\-_]+\]/g,
];

export function sanitizeStringValue(value: string): string {
  let sanitized = value;
  for (const pattern of SENSITIVE_STRING_PATTERNS) {
    sanitized = sanitized.replace(pattern, REDACTED_VALUE);
  }
  return sanitized;
}

/**
 * Defense-in-depth sanitizer run on every logged object and string argument
 * so deeply nested coordinates, tokens, or connection strings can never leak.
 */
export function sanitizeLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return sanitizeStringValue(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Error) {
    return {
      type: value.name,
      message: sanitizeStringValue(value.message),
    };
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = REDACTED_VALUE;
    } else {
      out[key] = sanitizeLogValue(entry, seen);
    }
  }
  return out;
}

export interface CreateLoggerOptions {
  level?: string;
  destination?: DestinationStream;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const pinoOptions: pino.LoggerOptions = {
    level: options.level ?? process.env["LOG_LEVEL"] ?? "info",
    base: { service: "rastalive-api" },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...REDACTED_PATHS],
      censor: REDACTED_VALUE,
    },
    formatters: {
      log(obj) {
        return sanitizeLogValue(obj) as Record<string, unknown>;
      },
    },
    hooks: {
      logMethod(args, method) {
        const sanitizedArgs = args.map((arg) => sanitizeLogValue(arg)) as Parameters<typeof method>;
        method.apply(this, sanitizedArgs);
      },
    },
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

export const logger: Logger = createLogger();
