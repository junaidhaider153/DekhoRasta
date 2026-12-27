import { z } from "zod";
import {
  ErrorCodeSchema,
  FlareTypeSchema,
  GuideWaypointDtoSchema,
  ParticipantLocationDtoSchema,
  ParticipantRoleSchema,
  RoadFlareDtoSchema,
  SafetyAlertDtoSchema,
  TripSnapshotSchema,
  VehicleTypeSchema,
} from "./schemas";

export const EventEnvelopeMetaSchema = z.object({
  eventId: z.string().uuid(),
  roomId: z.string().uuid(),
  roomStateVersion: z.number().int().positive(),
  serverTimestamp: z.string().datetime(),
});

export const SocketAuthSchema = z.object({
  token: z.string().min(1),
  roomId: z.string().uuid(),
});

// Client -> Server Socket.IO Events
export const ClientToServerEvents = {
  TRIP_JOIN: "trip:join",
  TRIP_RESYNC: "trip:resync",
  LOCATION_UPDATE: "location:update",
  ROADFLARE_CREATE: "roadflare:create",
  ROADFLARE_RECEIPT: "roadflare:receipt",
  GUIDEPIN_CREATE: "guidepin:create",
  GUIDEPIN_EXPIRE: "guidepin:expire",
  LOCATION_STOP: "location:stop",
  ROADFLARE_RESOLVE: "roadflare:resolve",
} as const;

// Server -> Client Socket.IO Events
export const ServerToClientEvents = {
  TRIP_STATE: "trip:state",
  TRIP_LOCATION: "trip:location",
  PARTICIPANT_STATUS: "participant:status",
  ROADFLARE_CREATED: "roadflare:created",
  ROADFLARE_STATUS: "roadflare:status",
  GUIDEPIN_CREATED: "guidepin:created",
  GUIDEPIN_EXPIRED: "guidepin:expired",
  LOCATION_CLEARED: "trip:location-cleared",
  ROADFLARE_RESOLVED: "roadflare:resolved",
  SAFETY_ALERT: "safety:alert",
  TRIP_ENDED: "trip:ended",
  TRIP_KILLED: "trip:killed",
  ERROR: "trip:error",
} as const;

// --- Client -> Server Payloads (Identity ALWAYS derived from JWT, never client payload) ---

export const LocationUpdatePayloadSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  accuracyM: z.number().finite().min(0).max(10000),
  speedMps: z.number().finite().min(0).max(150).nullable().optional(),
  headingDeg: z.number().finite().min(0).max(360).nullable().optional(),
  batteryPct: z.number().int().min(0).max(100).nullable().optional(),
  capturedAt: z.string().datetime(),
  sequence: z.number().int().nonnegative(),
  heartbeatOnly: z.boolean().optional(),
});

export const RoadFlareCreatePayloadSchema = z.object({
  idempotencyKey: z.string().uuid(),
  flareType: FlareTypeSchema,
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  note: z.string().trim().max(80).optional(),
});

export const RoadFlareReceiptPayloadSchema = z.object({
  eventId: z.string().uuid(),
  kind: z.enum(["DELIVERED", "ACKNOWLEDGED"]),
});

export const GuidePinCreatePayloadSchema = z.object({
  idempotencyKey: z.string().uuid(),
  label: z.string().trim().min(1).max(40),
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export const GuidePinExpirePayloadSchema = z.object({
  pinId: z.string().uuid(),
});

export const RoadFlareResolvePayloadSchema = z.object({
  flareId: z.string().uuid(),
});

export const TripResyncPayloadSchema = z.object({
  sinceTimestamp: z.string().datetime().optional(),
});

// --- Server -> Client Payloads ---

export const TripStateEventSchema = EventEnvelopeMetaSchema.extend({
  snapshot: TripSnapshotSchema,
});

export const TripLocationEventSchema = EventEnvelopeMetaSchema.extend({
  location: ParticipantLocationDtoSchema,
});

export const ParticipantStatusEventSchema = EventEnvelopeMetaSchema.extend({
  participantId: z.string().uuid(),
  displayName: z.string(),
  role: ParticipantRoleSchema,
  vehicleType: VehicleTypeSchema,
  membership: z.enum(["JOINED", "LEFT", "REMOVED"]),
  isOnline: z.boolean(),
  viewerCount: z.number().int().nonnegative(),
  lastSeenAt: z.string().datetime(),
});

export const RoadFlareCreatedEventSchema = EventEnvelopeMetaSchema.extend({
  flare: RoadFlareDtoSchema,
});

export const RoadFlareStatusEventSchema = EventEnvelopeMetaSchema.extend({
  flareId: z.string().uuid(),
  deliveredCount: z.number().int().nonnegative(),
  acknowledgedCount: z.number().int().nonnegative(),
});

export const GuidePinCreatedEventSchema = EventEnvelopeMetaSchema.extend({
  pin: GuideWaypointDtoSchema,
});

export const GuidePinExpiredEventSchema = EventEnvelopeMetaSchema.extend({
  pinId: z.string().uuid(),
});

export const LocationClearedEventSchema = EventEnvelopeMetaSchema.extend({
  participantId: z.string().uuid(),
});

export const RoadFlareResolvedEventSchema = EventEnvelopeMetaSchema.extend({
  flareId: z.string().uuid(),
});

export const SafetyAlertEventSchema = EventEnvelopeMetaSchema.extend({
  alert: SafetyAlertDtoSchema,
});

export const TripTerminalEventSchema = EventEnvelopeMetaSchema.extend({
  reason: z.enum(["COMPLETED", "EXPIRED", "KILLED"]),
});

export const TripErrorPayloadSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  idempotencyKey: z.string().uuid().optional(),
});

// --- Typed Socket.IO Maps ---

export interface ClientToServerEventMap {
  [ClientToServerEvents.TRIP_JOIN]: () => void;
  [ClientToServerEvents.TRIP_RESYNC]: (payload: z.infer<typeof TripResyncPayloadSchema>) => void;
  [ClientToServerEvents.LOCATION_UPDATE]: (
    payload: z.infer<typeof LocationUpdatePayloadSchema>
  ) => void;
  [ClientToServerEvents.ROADFLARE_CREATE]: (
    payload: z.infer<typeof RoadFlareCreatePayloadSchema>,
    ack?: (res: { ok: boolean; flareId?: string; error?: string }) => void
  ) => void;
  [ClientToServerEvents.ROADFLARE_RECEIPT]: (
    payload: z.infer<typeof RoadFlareReceiptPayloadSchema>
  ) => void;
  [ClientToServerEvents.GUIDEPIN_CREATE]: (
    payload: z.infer<typeof GuidePinCreatePayloadSchema>,
    ack?: (res: { ok: boolean; pinId?: string; error?: string }) => void
  ) => void;
  [ClientToServerEvents.GUIDEPIN_EXPIRE]: (
    payload: z.infer<typeof GuidePinExpirePayloadSchema>
  ) => void;
  [ClientToServerEvents.LOCATION_STOP]: () => void;
  [ClientToServerEvents.ROADFLARE_RESOLVE]: (
    payload: z.infer<typeof RoadFlareResolvePayloadSchema>
  ) => void;
}

export interface ServerToClientEventMap {
  [ServerToClientEvents.TRIP_STATE]: (payload: z.infer<typeof TripStateEventSchema>) => void;
  [ServerToClientEvents.TRIP_LOCATION]: (payload: z.infer<typeof TripLocationEventSchema>) => void;
  [ServerToClientEvents.PARTICIPANT_STATUS]: (
    payload: z.infer<typeof ParticipantStatusEventSchema>
  ) => void;
  [ServerToClientEvents.ROADFLARE_CREATED]: (
    payload: z.infer<typeof RoadFlareCreatedEventSchema>
  ) => void;
  [ServerToClientEvents.ROADFLARE_STATUS]: (
    payload: z.infer<typeof RoadFlareStatusEventSchema>
  ) => void;
  [ServerToClientEvents.GUIDEPIN_CREATED]: (
    payload: z.infer<typeof GuidePinCreatedEventSchema>
  ) => void;
  [ServerToClientEvents.GUIDEPIN_EXPIRED]: (
    payload: z.infer<typeof GuidePinExpiredEventSchema>
  ) => void;
  [ServerToClientEvents.LOCATION_CLEARED]: (
    payload: z.infer<typeof LocationClearedEventSchema>
  ) => void;
  [ServerToClientEvents.ROADFLARE_RESOLVED]: (
    payload: z.infer<typeof RoadFlareResolvedEventSchema>
  ) => void;
  [ServerToClientEvents.SAFETY_ALERT]: (payload: z.infer<typeof SafetyAlertEventSchema>) => void;
  [ServerToClientEvents.TRIP_ENDED]: (payload: z.infer<typeof TripTerminalEventSchema>) => void;
  [ServerToClientEvents.TRIP_KILLED]: (payload: z.infer<typeof TripTerminalEventSchema>) => void;
  [ServerToClientEvents.ERROR]: (payload: z.infer<typeof TripErrorPayloadSchema>) => void;
}
