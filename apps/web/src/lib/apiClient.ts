import {
  AcknowledgeSafetyAlertBodySchema,
  AcknowledgeSafetyAlertResponseSchema,
  CreateInviteBodySchema,
  CreateInviteResponseSchema,
  CreateTripBodySchema,
  CreateTripResponseSchema,
  DeletePushSubscriptionBodySchema,
  DeletePushSubscriptionResponseSchema,
  EndTripBodySchema,
  ErrorCodeSchema,
  ErrorEnvelopeSchema,
  JoinTripBodySchema,
  JoinTripResponseSchema,
  ListInvitesResponseSchema,
  PreviewTripBodySchema,
  PreviewTripResponseSchema,
  RegisterPushSubscriptionBodySchema,
  RegisterPushSubscriptionResponseSchema,
  RemoveParticipantResponseSchema,
  RevokeInviteResponseSchema,
  TripSnapshotSchema,
  type TripSnapshot,
} from "@rastalive/contracts";
import { z } from "zod";

export type ApiErrorCode =
  | z.infer<typeof ErrorCodeSchema>
  | "NETWORK_ERROR"
  | "REQUEST_TIMEOUT";

/**
 * Default HTTP timeout for DekhoRasta API calls (75 seconds).
 * Generous enough to cover a ~50–60s Render Free cold start (ADR-028) without
 * letting stalled cellular requests hang indefinitely.
 */
export const DEFAULT_API_TIMEOUT_MS = 75_000;

export interface ApiRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: ApiErrorCode;

  constructor(status: number, code: ApiErrorCode, message: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
  }
}

export interface UiErrorState {
  title: string;
  description: string;
  clearSession: boolean;
  recoverable: boolean;
}

/**
 * Maps API/Socket error codes to explicit user-facing recovery states per CLIENT_SPEC.md §7.
 */
export function mapErrorToUiState(code: ApiErrorCode | string): UiErrorState {
  switch (code) {
    case "INVITE_INVALID":
      return {
        title: "Invite link is invalid or expired",
        description:
          "This invite link may have been rotated, revoked, or expired. Ask the trip organiser for a fresh link or 6-character code.",
        clearSession: false,
        recoverable: false,
      };
    case "TRIP_NOT_FOUND":
      return {
        title: "Trip room not found",
        description:
          "Check the 6-character code and try again, or ask the organiser for a new invite link.",
        clearSession: true,
        recoverable: false,
      };
    case "TRIP_ENDED":
      return {
        title: "This trip has ended",
        description:
          "The organiser ended this trip or its temporary link expired. All live locations have been cleared.",
        clearSession: true,
        recoverable: false,
      };
    case "PARTICIPANT_REMOVED":
      return {
        title: "You were removed from this trip",
        description:
          "You are no longer an active member of this trip room. Ask the organiser if you need a new invite.",
        clearSession: true,
        recoverable: false,
      };
    case "ROOM_CAPACITY_REACHED":
      return {
        title: "Trip room is full",
        description:
          "This trip room has reached its current participant limit. Try joining as View Only or ask the organiser.",
        clearSession: false,
        recoverable: true,
      };
    case "SHORT_CODE_FORBIDDEN":
      return {
        title: "Private link required",
        description:
          "This trip mode does not accept 6-character codes. Ask the traveler for their private invite link.",
        clearSession: false,
        recoverable: false,
      };
    case "MODE_NOT_AVAILABLE":
      return {
        title: "Mode not available yet",
        description: "Only Convoy mode is active in this release.",
        clearSession: false,
        recoverable: true,
      };
    case "UNAUTHORIZED":
    case "FORBIDDEN":
      return {
        title: "Session no longer valid",
        description:
          "Your access to this trip room is no longer valid. Ask the organiser for an invite link or code to join.",
        clearSession: true,
        recoverable: false,
      };
    case "RATE_LIMITED":
      return {
        title: "Too many requests",
        description: "Please wait a moment and try again.",
        clearSession: false,
        recoverable: true,
      };
    case "REQUEST_TIMEOUT":
      return {
        title: "Request timed out",
        description:
          "The server took too long to respond. It may still be waking up or your signal dropped — check your connection and try again.",
        clearSession: false,
        recoverable: true,
      };
    case "NETWORK_ERROR":
      return {
        title: "You appear to be offline",
        description:
          "Could not reach DekhoRasta servers. Check your mobile data or Wi-Fi connection and retry.",
        clearSession: false,
        recoverable: true,
      };
    default:
      return {
        title: "Something went wrong",
        description: "Please try again or return to the home screen.",
        clearSession: false,
        recoverable: true,
      };
  }
}

export type TerminalReason = "KILLED" | "COMPLETED" | "EXPIRED";

export function mapTerminalReasonToUiState(reason: TerminalReason): UiErrorState {
  switch (reason) {
    case "KILLED":
      return {
        title: "Room Killed — Location Data Erased",
        description:
          "The organiser killed this room. All live locations, Road Flares, and invite links were immediately erased from the active database and everyone was disconnected.",
        clearSession: true,
        recoverable: false,
      };
    case "COMPLETED":
      return {
        title: "Trip Completed",
        description:
          "The organiser marked this trip complete. Active live locations and invite links have been cleared.",
        clearSession: true,
        recoverable: false,
      };
    case "EXPIRED":
      return {
        title: "Trip Expired",
        description:
          "This temporary trip room reached its expiry time and all active live location data has been cleared.",
        clearSession: true,
        recoverable: false,
      };
  }
}

export function getApiBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000")
    .trim()
    .replace(/\/+$/, "");
}

async function requestJson<T>(
  path: string,
  init: RequestInit,
  schema: z.ZodType<T>,
  options?: ApiRequestOptions
): Promise<T> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  const controller = new AbortController();
  let didTimeout = false;

  const externalSignal = options?.signal ?? init.signal ?? undefined;
  let onExternalAbort: (() => void) | null = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);

  let res: Response;
  let json: unknown = null;
  try {
    try {
      res = await fetchFn(`${getApiBaseUrl()}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch {
      if (didTimeout) {
        throw new ApiClientError(
          0,
          "REQUEST_TIMEOUT",
          "The request to DekhoRasta timed out. Please try again."
        );
      }
      throw new ApiClientError(0, "NETWORK_ERROR", "Unable to reach the DekhoRasta API.");
    }

    try {
      json = await res.json();
    } catch {
      if (didTimeout) {
        throw new ApiClientError(
          0,
          "REQUEST_TIMEOUT",
          "The request to DekhoRasta timed out while reading the response. Please try again."
        );
      }
      // Non-JSON response handled below.
    }
  } finally {
    clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  if (!res.ok) {
    const parsedErr = ErrorEnvelopeSchema.safeParse(json);
    if (parsedErr.success) {
      throw new ApiClientError(
        res.status,
        parsedErr.data.error.code,
        parsedErr.data.error.message
      );
    }
    const fallbackCode: ApiErrorCode =
      res.status === 401
        ? "UNAUTHORIZED"
        : res.status === 403
          ? "FORBIDDEN"
          : res.status === 404
            ? "TRIP_NOT_FOUND"
            : res.status === 409
              ? "ROOM_CAPACITY_REACHED"
              : res.status === 410
                ? "TRIP_ENDED"
                : res.status === 429
                  ? "RATE_LIMITED"
                  : "INTERNAL_ERROR";
    throw new ApiClientError(res.status, fallbackCode, "Request failed.");
  }

  return schema.parse(json);
}

export async function createTrip(
  input: z.input<typeof CreateTripBodySchema>,
  options?: ApiRequestOptions
): Promise<z.infer<typeof CreateTripResponseSchema>> {
  const body = CreateTripBodySchema.parse(input);
  return requestJson(
    "/api/v1/trips",
    { method: "POST", body: JSON.stringify(body) },
    CreateTripResponseSchema,
    options
  );
}

export async function previewTrip(
  input: z.input<typeof PreviewTripBodySchema>,
  options?: ApiRequestOptions
): Promise<z.infer<typeof PreviewTripResponseSchema>> {
  const body = PreviewTripBodySchema.parse(input);
  return requestJson(
    "/api/v1/trips/preview",
    { method: "POST", body: JSON.stringify(body) },
    PreviewTripResponseSchema,
    options
  );
}

export async function joinTrip(
  input: z.input<typeof JoinTripBodySchema>,
  options?: ApiRequestOptions
): Promise<z.infer<typeof JoinTripResponseSchema>> {
  const body = JoinTripBodySchema.parse(input);
  return requestJson(
    "/api/v1/trips/join",
    { method: "POST", body: JSON.stringify(body) },
    JoinTripResponseSchema,
    options
  );
}

export async function getTripState(
  roomId: string,
  sessionToken: string,
  options?: ApiRequestOptions
): Promise<TripSnapshot> {
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/state`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${sessionToken}` },
    },
    TripSnapshotSchema,
    options
  );
}

const EndTripResponseSchema = z.object({
  roomId: z.string().uuid(),
  status: z.enum(["COMPLETED", "KILLED"]),
  endedAt: z.string().datetime(),
});

export async function endTrip(
  roomId: string,
  sessionToken: string,
  action: "COMPLETE" | "KILL",
  options?: ApiRequestOptions
): Promise<z.infer<typeof EndTripResponseSchema>> {
  const body = EndTripBodySchema.parse({ action });
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/end`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(body),
    },
    EndTripResponseSchema,
    options
  );
}

export async function removeOrLeaveParticipant(
  roomId: string,
  participantId: string,
  sessionToken: string,
  options?: ApiRequestOptions
): Promise<z.infer<typeof RemoveParticipantResponseSchema>> {
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(participantId)}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${sessionToken}` },
    },
    RemoveParticipantResponseSchema,
    options
  );
}

export async function createOrRotateInvite(
  roomId: string,
  sessionToken: string,
  input: z.input<typeof CreateInviteBodySchema>,
  options?: ApiRequestOptions
): Promise<z.infer<typeof CreateInviteResponseSchema>> {
  const body = CreateInviteBodySchema.parse(input);
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/invitations`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(body),
    },
    CreateInviteResponseSchema,
    options
  );
}

export async function listInvitations(
  roomId: string,
  sessionToken: string,
  options?: ApiRequestOptions
): Promise<z.infer<typeof ListInvitesResponseSchema>> {
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/invitations`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${sessionToken}` },
    },
    ListInvitesResponseSchema,
    options
  );
}

export async function revokeInvitation(
  roomId: string,
  inviteId: string,
  sessionToken: string,
  options?: ApiRequestOptions
): Promise<z.infer<typeof RevokeInviteResponseSchema>> {
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/invitations/${encodeURIComponent(inviteId)}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${sessionToken}` },
    },
    RevokeInviteResponseSchema,
    options
  );
}

export async function acknowledgeSafetyAlert(
  roomId: string,
  alertId: string,
  sessionToken: string,
  action: "ACKNOWLEDGE" | "DISMISS" = "ACKNOWLEDGE",
  options?: ApiRequestOptions
): Promise<z.infer<typeof AcknowledgeSafetyAlertResponseSchema>> {
  const body = AcknowledgeSafetyAlertBodySchema.parse({ action });
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/alerts/${encodeURIComponent(alertId)}/ack`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(body),
    },
    AcknowledgeSafetyAlertResponseSchema,
    options
  );
}

export async function registerPushSubscription(
  roomId: string,
  sessionToken: string,
  input: z.input<typeof RegisterPushSubscriptionBodySchema>,
  options?: ApiRequestOptions
): Promise<z.infer<typeof RegisterPushSubscriptionResponseSchema>> {
  const body = RegisterPushSubscriptionBodySchema.parse(input);
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/push-subscriptions`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(body),
    },
    RegisterPushSubscriptionResponseSchema,
    options
  );
}

export async function deletePushSubscriptions(
  roomId: string,
  sessionToken: string,
  input: z.input<typeof DeletePushSubscriptionBodySchema> = {},
  options?: ApiRequestOptions
): Promise<z.infer<typeof DeletePushSubscriptionResponseSchema>> {
  const body = DeletePushSubscriptionBodySchema.parse(input);
  return requestJson(
    `/api/v1/trips/${encodeURIComponent(roomId)}/push-subscriptions`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(body),
    },
    DeletePushSubscriptionResponseSchema,
    options
  );
}
