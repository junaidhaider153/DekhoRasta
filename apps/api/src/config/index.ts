import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";
import { TripModeSchema } from "@rastalive/contracts";

const PLACEHOLDER_PREFIX = "replace-with";

function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

const SecretStringSchema = z
  .string()
  .trim()
  .min(32, "Secret must be at least 32 characters")
  .refine((val) => !val.toLowerCase().startsWith(PLACEHOLDER_PREFIX), {
    message: "Secret must not use a placeholder value",
  });

const HttpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((val) => val.startsWith("http://") || val.startsWith("https://"), {
    message: "URL must use http:// or https://",
  })
  .transform(stripTrailingSlash);

const TrustProxyHopsSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, "TRUST_PROXY_HOPS must be a non-negative integer (0..5); never 'true'")
  .transform((v) => Number(v))
  .pipe(z.number().int().min(0).max(5));

export const EnvConfigSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).optional(),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    TRUST_PROXY_HOPS: z
      .preprocess(
        (val) => (val === "" || val === undefined ? undefined : val),
        TrustProxyHopsSchema.optional()
      )
      .transform((v) => v ?? 1),
    DATABASE_URL: z.string().trim().min(1, "DATABASE_URL is required"),
    SESSION_JWT_SECRET: SecretStringSchema,
    INVITE_HMAC_SECRET: SecretStringSchema,
    CORS_ORIGIN: HttpUrlSchema,
    PUBLIC_WEB_URL: HttpUrlSchema.optional(),
    TRIP_CREATION_DISABLED: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => v === "true"),
    VAPID_PUBLIC_KEY: z.string().trim().min(1).optional(),
    VAPID_PRIVATE_KEY: z.string().trim().min(1).optional(),
    VAPID_SUBJECT: z
      .string()
      .trim()
      .refine((v) => v.startsWith("mailto:") || v.startsWith("https://"), {
        message: "VAPID_SUBJECT must start with mailto: or https://",
      })
      .optional(),
  })
  .transform((env) => ({
    nodeEnv: env.NODE_ENV,
    port: env.PORT ?? env.API_PORT,
    trustProxyHops: env.TRUST_PROXY_HOPS,
    databaseUrl: env.DATABASE_URL,
    sessionJwtSecret: env.SESSION_JWT_SECRET,
    inviteHmacSecret: env.INVITE_HMAC_SECRET,
    corsOrigin: env.CORS_ORIGIN,
    publicWebUrl: env.PUBLIC_WEB_URL ?? env.CORS_ORIGIN,
    tripCreationDisabled: env.TRIP_CREATION_DISABLED,
    vapidPublicKey: env.VAPID_PUBLIC_KEY ?? null,
    vapidPrivateKey: env.VAPID_PRIVATE_KEY ?? null,
    vapidSubject: env.VAPID_SUBJECT ?? null,
  }));

export type EnvConfig = z.infer<typeof EnvConfigSchema>;

export const TripPolicyConfigSchema = z.object({
  version: z.string().min(1),
  room: z.object({
    default_ttl_hours: z.number().int().min(1).max(24),
    max_ttl_hours: z.number().int().min(1).max(24),
    short_code_length: z.number().int().min(6).max(12),
    short_code_alphabet: z
      .string()
      .min(16)
      .refine((alpha) => !/[0O1I]/i.test(alpha), {
        message: "short_code_alphabet must exclude ambiguous characters (0, O, 1, I)",
      }),
    short_code_allowed_modes: z
      .array(TripModeSchema)
      .refine((modes) => !modes.includes("SAFE_TRIP"), {
        message: "SECURITY VIOLATION (ADR-007): SAFE_TRIP is forbidden in short_code_allowed_modes",
      }),
    enabled_modes: z.array(TripModeSchema).min(1),
    ended_room_tombstone_hours: z.number().int().positive(),
    expiry_sweep_interval_sec: z.number().int().positive(),
    invite_token_bytes: z.number().int().min(24),
    max_display_name_length: z.number().int().positive(),
    max_vehicle_info_length: z.number().int().positive(),
    max_guide_pin_label_length: z.number().int().positive(),
    max_active_guide_pins_per_room: z.number().int().positive(),
    flare_default_ttl_minutes: z.number().int().positive(),
    flare_emergency_ttl_minutes: z.number().int().positive(),
    guide_pin_ttl_minutes: z.number().int().positive(),
    never_connected_release_minutes: z.number().int().positive(),
    safety_alert_retention_hours: z.number().int().positive(),
  }),
  capacity_initial_caps: z.object({
    convoy_max_senders: z.number().int().positive(),
    guide_me_max_senders: z.number().int().positive(),
    safe_trip_max_senders: z.number().int().positive(),
    safe_trip_max_guardians: z.number().int().positive(),
    max_viewers_per_room: z.number().int().positive(),
    max_active_rooms: z.number().int().positive(),
  }),
  credentials: z.object({
    participant_jwt_ttl_hours: z.number().int().positive().max(24),
    jwt_algorithm: z.literal("HS256"),
    invite_hmac_algorithm: z.literal("sha256"),
  }),
  rate_limits: z.object({
    create_trip_per_ip_per_minute: z.number().int().positive(),
    create_trip_per_ip_per_hour: z.number().int().positive(),
    short_code_lookup_per_ip_per_minute: z.number().int().positive(),
    join_trip_per_ip_per_minute: z.number().int().positive(),
    short_code_failures_global_per_minute: z.number().int().positive(),
    location_update_max_per_participant_per_10s: z.number().int().positive(),
    flare_create_per_participant_per_minute: z.number().int().positive(),
    guide_pin_create_per_guide_per_minute: z.number().int().positive(),
  }),
});

export type TripPolicyConfig = z.infer<typeof TripPolicyConfigSchema>;

export const GeospatialConfigSchema = z
  .object({
    version: z.string().min(1),
    accuracy_gate: z.object({
      high_confidence_max_m: z.number().positive(),
      degraded_warning_max_m: z.number().positive(),
      reject_above_m: z.number().positive(),
      first_fix_max_m: z.number().positive(),
      max_plausible_speed_mps: z.number().positive(),
      heading_min_speed_mps: z.number().nonnegative(),
      max_client_clock_skew_sec: z.number().int().positive(),
    }),
    adaptive_cadence: z.object({
      highway_min_speed_mps: z.number().positive(),
      highway_broadcast_interval_ms: z.number().int().positive(),
      highway_db_checkpoint_ms: z.number().int().positive(),
      slow_min_speed_mps: z.number().positive(),
      slow_broadcast_interval_ms: z.number().int().positive(),
      slow_db_checkpoint_ms: z.number().int().positive(),
      stationary_displacement_m: z.number().positive(),
      stationary_heartbeat_ms: z.number().int().positive(),
      refresh_fix_after_ms: z.number().int().positive(),
    }),
    freshness_ui_thresholds_sec: z.object({
      live_max_sec: z.number().int().positive(),
      weak_signal_max_sec: z.number().int().positive(),
      position_stale_after_sec: z.number().int().positive(),
    }),
    guardian_anomalies_phase_2: z.object({
      off_route_distance_m: z.number().positive(),
      off_route_persist_sec: z.number().int().positive(),
      unplanned_stop_radius_m: z.number().positive(),
      unplanned_stop_persist_sec: z.number().int().positive(),
      unplanned_stop_min_dest_distance_m: z.number().positive(),
      low_battery_pct: z.number().int().min(1).max(100),
      signal_lost_sec: z.number().int().positive(),
    }),
    mapping: z.object({
      primary_renderer: z.string().min(1),
      fallback_renderer: z.literal("list_view"),
      default_style_url: z.string().url(),
      route_recalc_min_deviation_m: z.number().positive(),
      route_recalc_cooldown_sec: z.number().int().positive(),
    }),
  })
  .refine(
    (cfg) =>
      cfg.adaptive_cadence.stationary_heartbeat_ms <
      cfg.freshness_ui_thresholds_sec.live_max_sec * 1000,
    {
      message: "stationary_heartbeat_ms must remain below live_max_sec",
    }
  );

export type GeospatialConfig = z.infer<typeof GeospatialConfigSchema>;

export interface AppConfig {
  env: EnvConfig;
  tripPolicy: TripPolicyConfig;
  geospatial: GeospatialConfig;
}

const DEFAULT_CONFIGS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../configs"
);

export function loadEnvConfig(rawEnv: Record<string, string | undefined> = process.env): EnvConfig {
  return EnvConfigSchema.parse(rawEnv);
}

export function loadTripPolicyConfig(configsDir = DEFAULT_CONFIGS_DIR): TripPolicyConfig {
  const filePath = path.join(configsDir, "trip_policy.yaml");
  const parsed: unknown = YAML.parse(fs.readFileSync(filePath, "utf8"));
  return TripPolicyConfigSchema.parse(parsed);
}

export function loadGeospatialConfig(configsDir = DEFAULT_CONFIGS_DIR): GeospatialConfig {
  const filePath = path.join(configsDir, "geospatial.yaml");
  const parsed: unknown = YAML.parse(fs.readFileSync(filePath, "utf8"));
  return GeospatialConfigSchema.parse(parsed);
}

export function loadAppConfig(
  rawEnv: Record<string, string | undefined> = process.env,
  configsDir = DEFAULT_CONFIGS_DIR
): AppConfig {
  return {
    env: loadEnvConfig(rawEnv),
    tripPolicy: loadTripPolicyConfig(configsDir),
    geospatial: loadGeospatialConfig(configsDir),
  };
}
