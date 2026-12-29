import { z } from "zod";

export const TripModeSchema = z.enum(["CONVOY", "GUIDE_ME", "SAFE_TRIP"]);
export const TripRoomStatusSchema = z.enum([
  "CREATED",
  "ACTIVE",
  "ALERTED",
  "COMPLETED",
  "EXPIRED",
  "KILLED",
]);
export const ParticipantRoleSchema = z.enum([
  "CREATOR",
  "TRAVELER",
  "GUIDE",
  "VIEWER",
  "GUARDIAN",
]);
export const VehicleTypeSchema = z.enum([
  "CAR",
  "BIKE",
  "VAN",
  "BUS",
  "RICKSHAW",
  "WALKING",
  "OTHER",
]);
export const FlareTypeSchema = z.enum([
  "CHAI",
  "FUEL",
  "PUNCTURE",
  "TRAFFIC",
  "WAIT_UP",
  "REACHED",
  "EMERGENCY",
]);
export const FlareStatusSchema = z.enum(["ACTIVE", "RESOLVED", "EXPIRED"]);
export const SafetyAlertTypeSchema = z.enum([
  "OFF_ROUTE",
  "UNPLANNED_STOP",
  "LOW_BATTERY",
  "SIGNAL_LOST",
  "MANUAL_EMERGENCY",
]);
export const FreshnessStateSchema = z.enum([
  "LIVE",
  "WEAK_SIGNAL",
  "STALE",
  "RECONNECTING",
  "DISCONNECTED",
  "ENDED",
]);

export const ErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "TRIP_NOT_FOUND",
  "TRIP_ENDED",
  "SHORT_CODE_FORBIDDEN",
  "ROOM_CAPACITY_REACHED",
  "PIN_LIMIT_REACHED",
  "RATE_LIMITED",
  "ROUTING_UNAVAILABLE",
  "MODE_NOT_AVAILABLE",
  "INVITE_INVALID",
  "PARTICIPANT_REMOVED",
  "INTERNAL_ERROR",
]);

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export const LatLngSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

/** RFC 7946 GeoJSON position [lng, lat] with strict WGS84 bounds. */
export const GeoJsonPositionSchema = z.tuple([
  z.number().finite().min(-180).max(180),
  z.number().finite().min(-90).max(90),
]);

/** Validated GeoJSON LineString route corridor (capped at 500 vertices to stay within 16KB body limit). */
export const RouteGeoJsonLineStringSchema = z.object({
  type: z.literal("LineString"),
  coordinates: z.array(GeoJsonPositionSchema).min(2).max(500),
});

export const SetTripRouteBodySchema = z.object({
  routeGeojson: RouteGeoJsonLineStringSchema.nullable(),
});

export const SetTripRouteResponseSchema = z.object({
  roomId: z.string().uuid(),
  vertexCount: z.number().int().nonnegative(),
  updatedAt: z.string().datetime(),
});

export const AcknowledgeSafetyAlertBodySchema = z.object({
  action: z.enum(["ACKNOWLEDGE", "DISMISS"]).default("ACKNOWLEDGE"),
});

export const PushChannelSchema = z.enum(["WEB_PUSH", "EXPO_PUSH"]);

export const RegisterPushSubscriptionBodySchema = z.discriminatedUnion("channel", [
  z.object({
    channel: z.literal("WEB_PUSH"),
    endpoint: z
      .string()
      .trim()
      .url()
      .max(2048)
      .refine((url) => url.startsWith("https://"), {
        message: "Web Push endpoint must use https://",
      }),
    keys: z.object({
      p256dh: z.string().trim().min(16).max(255),
      auth: z.string().trim().min(8).max(255),
    }),
  }),
  z.object({
    channel: z.literal("EXPO_PUSH"),
    expoPushToken: z
      .string()
      .trim()
      .min(16)
      .max(255)
      .refine((tok) => /^Expo(?:nent)?PushToken\[[A-Za-z0-9\-_]+\]$/.test(tok), {
        message: "Invalid Expo push token format",
      }),
  }),
]);

export const RegisterPushSubscriptionResponseSchema = z.object({
  subscriptionId: z.string().uuid(),
  channel: PushChannelSchema,
  active: z.literal(true),
});

export const DeletePushSubscriptionBodySchema = z.object({
  subscriptionId: z.string().uuid().optional(),
  endpoint: z.string().trim().url().max(2048).optional(),
  expoPushToken: z.string().trim().min(16).max(255).optional(),
});

export const DeletePushSubscriptionResponseSchema = z.object({
  deletedCount: z.number().int().nonnegative(),
});

// --- REST Request Bodies ---

export const CreateTripBodySchema = z.object({
  mode: TripModeSchema,
  title: z.string().trim().min(2).max(120),
  creatorDisplayName: z.string().trim().min(1).max(40),
  vehicleType: VehicleTypeSchema.default("CAR"),
  vehicleInfo: z.string().trim().max(40).optional(),
  ttlHours: z.number().int().min(1).max(24).default(4),
  destination: z
    .object({
      label: z.string().trim().min(1).max(160),
      lat: z.number().finite().min(-90).max(90),
      lng: z.number().finite().min(-180).max(180),
    })
    .optional(),
});

/** Same alphabet as configs/trip_policy.yaml `short_code_alphabet`. */
export const ShortCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);

const hasOneCredential = (v: { inviteToken?: string | undefined; shortCode?: string | undefined }) =>
  Boolean(v.inviteToken) !== Boolean(v.shortCode);
const oneCredentialMessage = { message: "Send exactly one of inviteToken or shortCode" };

export const PreviewTripBodySchema = z
  .object({
    inviteToken: z.string().min(20).max(128).optional(),
    shortCode: ShortCodeSchema.optional(),
  })
  .refine(hasOneCredential, oneCredentialMessage);

export const PreviewTripResponseSchema = z.object({
  mode: TripModeSchema,
  title: z.string(),
  expiresAt: z.string().datetime(),
  serverTime: z.string().datetime(),
});

// GUIDE and GUARDIAN are NEVER client-selectable: the server derives them from the invite purpose.
export const JoinTripBodySchema = z
  .object({
    inviteToken: z.string().min(20).max(128).optional(),
    shortCode: ShortCodeSchema.optional(),
    displayName: z.string().trim().min(1).max(40),
    requestedRole: z.enum(["TRAVELER", "VIEWER"]).default("TRAVELER"),
    vehicleType: VehicleTypeSchema.default("CAR"),
    vehicleInfo: z.string().trim().max(40).optional(),
  })
  .refine(hasOneCredential, oneCredentialMessage);

export const InvitePurposeSchema = z.enum([
  "GENERAL_JOIN",
  "GUIDE_JOIN",
  "SAFE_TRIP_GUARDIAN",
]);
export const InviteStatusSchema = z.enum(["ACTIVE", "REVOKED", "EXPIRED", "CONSUMED"]);

export const CreateInviteBodySchema = z.object({
  purpose: InvitePurposeSchema,
  label: z.string().trim().min(1).max(40).optional(),
  useLimit: z.number().int().min(1).max(50).optional(),
  /** true = revoke earlier invites of this purpose and issue a new short code (CONVOY/GUIDE_ME only). */
  rotate: z.boolean().default(false),
});

export const EndTripBodySchema = z.object({
  action: z.enum(["COMPLETE", "KILL"]),
});

// --- Domain Snapshots & Responses ---

export const CreateInviteResponseSchema = z.object({
  inviteId: z.string().uuid(),
  inviteUrl: z.string().url(),
  shortCode: z.string().length(6).nullable(),
});

export const ParticipantLocationDtoSchema = z.object({
  participantId: z.string().uuid(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().nonnegative(),
  speedMps: z.number().nullable(),
  headingDeg: z.number().min(0).max(360).nullable(),
  batteryPct: z.number().int().min(0).max(100).nullable(),
  sequence: z.number().int().nonnegative(),
  capturedAt: z.string().datetime(),
  receivedAt: z.string().datetime(),
});

export const HttpLocationUpdateResponseSchema = z.object({
  location: ParticipantLocationDtoSchema,
  roomStateVersion: z.number().int().positive(),
  serverTimestamp: z.string().datetime(),
});

export const HttpLocationStopResponseSchema = z.object({
  cleared: z.literal(true),
  participantId: z.string().uuid(),
  roomId: z.string().uuid(),
  roomStateVersion: z.number().int().positive(),
  serverTimestamp: z.string().datetime(),
});

export const ParticipantDtoSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  role: ParticipantRoleSchema,
  vehicleType: VehicleTypeSchema,
  vehicleInfo: z.string().nullable(),
  isOnline: z.boolean(),
  lastSeenAt: z.string().datetime(),
  location: ParticipantLocationDtoSchema.nullable(),
});

export const RoadFlareDtoSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string().uuid(),
  participantId: z.string().uuid(),
  displayName: z.string(),
  flareType: FlareTypeSchema,
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  note: z.string().nullable(),
  status: FlareStatusSchema,
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});

export const GuideWaypointDtoSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string().uuid(),
  createdById: z.string().uuid(),
  label: z.string().max(40),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  active: z.boolean(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});

export const SafetyAlertDtoSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string().uuid(),
  participantId: z.string().uuid(),
  alertType: SafetyAlertTypeSchema,
  status: z.enum(["OPEN", "ACKNOWLEDGED", "RESOLVED", "DISMISSED"]),
  advisoryMessage: z.string(),
  createdAt: z.string().datetime(),
});

export const AcknowledgeSafetyAlertResponseSchema = z.object({
  alert: SafetyAlertDtoSchema,
});

export const TripSnapshotSchema = z.object({
  roomId: z.string().uuid(),
  mode: TripModeSchema,
  title: z.string(),
  shortCode: z.string().length(6).nullable(), // null for SAFE_TRIP and for every non-creator
  status: TripRoomStatusSchema,
  version: z.number().int().positive(),
  destination: z
    .object({
      label: z.string(),
      lat: z.number(),
      lng: z.number(),
    })
    .nullable(),
  viewerCount: z.number().int().nonnegative(),
  participants: z.array(ParticipantDtoSchema),
  activeFlares: z.array(RoadFlareDtoSchema),
  activeGuidePins: z.array(GuideWaypointDtoSchema),
  activeSafetyAlerts: z.array(SafetyAlertDtoSchema),
  expiresAt: z.string().datetime(),
  serverTime: z.string().datetime(),
});

export const TripInviteParticipantSummarySchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  role: ParticipantRoleSchema,
  status: z.enum(["JOINED", "LEFT", "REMOVED"]),
  isOnline: z.boolean(),
  lastSeenAt: z.string().datetime(),
});

/**
 * Redacted invite metadata for GET /api/v1/trips/:id/invitations.
 * Intentionally omits tokenDigest and plaintext invite tokens (ADR-007).
 */
export const TripInviteSummaryDtoSchema = z.object({
  id: z.string().uuid(),
  roomId: z.string().uuid(),
  purpose: InvitePurposeSchema,
  label: z.string().max(40).nullable(),
  status: InviteStatusSchema,
  useLimit: z.number().int().positive().nullable(),
  useCount: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable(),
  joinedParticipants: z.array(TripInviteParticipantSummarySchema),
});

export const ListInvitesResponseSchema = z.object({
  roomId: z.string().uuid(),
  invitations: z.array(TripInviteSummaryDtoSchema),
});

export const RevokeInviteResponseSchema = z.object({
  inviteId: z.string().uuid(),
  revokedAt: z.string().datetime(),
  removedParticipantIds: z.array(z.string().uuid()),
});

export const CreateTripResponseSchema = z.object({
  roomId: z.string().uuid(),
  participantId: z.string().uuid(),
  sessionToken: z.string().min(1),
  shortCode: z.string().length(6).nullable(),
  /** Non-null general join URL for CONVOY/GUIDE_ME; strictly null for SAFE_TRIP (per-guardian links issued via POST /invitations). */
  inviteUrl: z.string().url().nullable(),
  snapshot: TripSnapshotSchema,
});

export const JoinTripResponseSchema = z.object({
  roomId: z.string().uuid(),
  participantId: z.string().uuid(),
  sessionToken: z.string().min(1),
  snapshot: TripSnapshotSchema,
});

export const RemoveParticipantResponseSchema = z.object({
  removedParticipantId: z.string().uuid(),
  action: z.enum(["REMOVED", "LEFT"]),
  /** Non-null when creator removes a member and general invite + shortCode rotate; null on self-leave or SAFE_TRIP. */
  rotatedInvite: CreateInviteResponseSchema.nullable(),
});

export type TripMode = z.infer<typeof TripModeSchema>;
export type TripRoomStatus = z.infer<typeof TripRoomStatusSchema>;
export type ParticipantRole = z.infer<typeof ParticipantRoleSchema>;
export type FlareType = z.infer<typeof FlareTypeSchema>;
export type FreshnessState = z.infer<typeof FreshnessStateSchema>;
export type TripSnapshot = z.infer<typeof TripSnapshotSchema>;
export type ParticipantDto = z.infer<typeof ParticipantDtoSchema>;
export type ParticipantLocationDto = z.infer<typeof ParticipantLocationDtoSchema>;
export type RoadFlareDto = z.infer<typeof RoadFlareDtoSchema>;
export type GuideWaypointDto = z.infer<typeof GuideWaypointDtoSchema>;
export type SafetyAlertDto = z.infer<typeof SafetyAlertDtoSchema>;
export type InvitePurpose = z.infer<typeof InvitePurposeSchema>;
export type InviteStatus = z.infer<typeof InviteStatusSchema>;
export type TripInviteSummaryDto = z.infer<typeof TripInviteSummaryDtoSchema>;
export type ListInvitesResponse = z.infer<typeof ListInvitesResponseSchema>;
export type RevokeInviteResponse = z.infer<typeof RevokeInviteResponseSchema>;
export type RouteGeoJsonLineString = z.infer<typeof RouteGeoJsonLineStringSchema>;
export type SetTripRouteBody = z.infer<typeof SetTripRouteBodySchema>;
export type SetTripRouteResponse = z.infer<typeof SetTripRouteResponseSchema>;
export type AcknowledgeSafetyAlertBody = z.infer<typeof AcknowledgeSafetyAlertBodySchema>;
export type AcknowledgeSafetyAlertResponse = z.infer<typeof AcknowledgeSafetyAlertResponseSchema>;
export type PushChannel = z.infer<typeof PushChannelSchema>;
export type RegisterPushSubscriptionBody = z.infer<typeof RegisterPushSubscriptionBodySchema>;
export type RegisterPushSubscriptionResponse = z.infer<typeof RegisterPushSubscriptionResponseSchema>;
export type DeletePushSubscriptionBody = z.infer<typeof DeletePushSubscriptionBodySchema>;
export type DeletePushSubscriptionResponse = z.infer<typeof DeletePushSubscriptionResponseSchema>;
export type HttpLocationUpdateResponse = z.infer<typeof HttpLocationUpdateResponseSchema>;
export type HttpLocationStopResponse = z.infer<typeof HttpLocationStopResponseSchema>;
export type RemoveParticipantResponse = z.infer<typeof RemoveParticipantResponseSchema>;
