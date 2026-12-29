import {
  CreateTripBodySchema,
  CreateTripResponseSchema,
  EndTripBodySchema,
  ErrorCodeSchema,
  ErrorEnvelopeSchema,
  HttpLocationStopResponseSchema,
  HttpLocationUpdateResponseSchema,
  JoinTripBodySchema,
  JoinTripResponseSchema,
  LocationUpdatePayloadSchema,
  PreviewTripBodySchema,
  PreviewTripResponseSchema,
  RemoveParticipantResponseSchema,
  ShortCodeSchema,
  TripSnapshotSchema,
  type HttpLocationStopResponse,
  type HttpLocationUpdateResponse,
  type TripSnapshot,
} from "@rastalive/contracts";
import { z } from "zod";

export const DEFAULT_MOBILE_API_URL = "https://dekhorasta.onrender.com";

export type MobileApiErrorCode = z.infer<typeof ErrorCodeSchema> | "NETWORK_ERROR";

export class MobileApiError extends Error {
  public readonly status: number;
  public readonly code: MobileApiErrorCode;

  constructor(status: number, code: MobileApiErrorCode, message: string) {
    super(message);
    this.name = "MobileApiError";
    this.status = status;
    this.code = code;
  }

  public get isTerminal(): boolean {
    return (
      this.status === 401 ||
      this.status === 403 ||
      this.status === 410 ||
      this.code === "TRIP_ENDED" ||
      this.code === "PARTICIPANT_REMOVED" ||
      this.code === "UNAUTHORIZED"
    );
  }

  public get isNetworkError(): boolean {
    return this.status === 0 || this.code === "NETWORK_ERROR";
  }
}

export function getDefaultApiBaseUrl(rawEnv: Record<string, string | undefined> = process.env): string {
  const configured = rawEnv["EXPO_PUBLIC_API_URL"]?.trim();
  const base = configured && configured.length > 0 ? configured : DEFAULT_MOBILE_API_URL;
  return base.replace(/\/+$/, "");
}

export type ParsedJoinCredential =
  | { kind: "code"; value: string }
  | { kind: "token"; value: string };

/**
 * Parses either a 6-character short code or a fragment-only `#t=<token>` invite URL/token.
 */
export function parseJoinCredentialInput(rawInput: string): ParsedJoinCredential | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  const normalizedCode = trimmed.toUpperCase();
  if (ShortCodeSchema.safeParse(normalizedCode).success) {
    return { kind: "code", value: normalizedCode };
  }

  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    const params = new URLSearchParams(trimmed.slice(hashIdx + 1));
    const token = params.get("t")?.trim();
    if (token && token.length >= 20 && token.length <= 128) {
      return { kind: "token", value: token };
    }
    const code = params.get("c")?.trim().toUpperCase();
    if (code && ShortCodeSchema.safeParse(code).success) {
      return { kind: "code", value: code };
    }
  }

  if (/^[A-Za-z0-9\-_]{20,128}$/.test(trimmed)) {
    return { kind: "token", value: trimmed };
  }

  return null;
}

const EndTripResponseSchema = z.object({
  roomId: z.string().uuid(),
  status: z.enum(["COMPLETED", "KILLED"]),
  endedAt: z.string().datetime(),
});

async function requestJson<T>(
  baseUrl: string,
  path: string,
  init: RequestInit,
  schema: z.ZodType<T>,
  fetchImpl: typeof fetch = fetch
): Promise<T> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetchImpl(`${cleanBase}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  } catch {
    throw new MobileApiError(0, "NETWORK_ERROR", "Unable to reach DekhoRasta server. Check your connection.");
  }

  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // Non-JSON response handled below.
  }

  if (!res.ok) {
    const parsedErr = ErrorEnvelopeSchema.safeParse(json);
    if (parsedErr.success) {
      throw new MobileApiError(res.status, parsedErr.data.error.code, parsedErr.data.error.message);
    }
    const fallbackCode: MobileApiErrorCode =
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
    throw new MobileApiError(res.status, fallbackCode, "Request failed.");
  }

  return schema.parse(json);
}

export async function createTrip(
  baseUrl: string,
  input: z.input<typeof CreateTripBodySchema>,
  fetchImpl: typeof fetch = fetch
): Promise<z.infer<typeof CreateTripResponseSchema>> {
  const body = CreateTripBodySchema.parse(input);
  return requestJson(
    baseUrl,
    "/api/v1/trips",
    { method: "POST", body: JSON.stringify(body) },
    CreateTripResponseSchema,
    fetchImpl
  );
}

export async function previewTrip(
  baseUrl: string,
  input: z.input<typeof PreviewTripBodySchema>,
  fetchImpl: typeof fetch = fetch
): Promise<z.infer<typeof PreviewTripResponseSchema>> {
  const body = PreviewTripBodySchema.parse(input);
  return requestJson(
    baseUrl,
    "/api/v1/trips/preview",
    { method: "POST", body: JSON.stringify(body) },
    PreviewTripResponseSchema,
    fetchImpl
  );
}

export async function joinTrip(
  baseUrl: string,
  input: z.input<typeof JoinTripBodySchema>,
  fetchImpl: typeof fetch = fetch
): Promise<z.infer<typeof JoinTripResponseSchema>> {
  const body = JoinTripBodySchema.parse(input);
  return requestJson(
    baseUrl,
    "/api/v1/trips/join",
    { method: "POST", body: JSON.stringify(body) },
    JoinTripResponseSchema,
    fetchImpl
  );
}

export async function getTripState(
  baseUrl: string,
  roomId: string,
  sessionToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<TripSnapshot> {
  return requestJson(
    baseUrl,
    `/api/v1/trips/${encodeURIComponent(roomId)}/state`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${sessionToken}` },
    },
    TripSnapshotSchema,
    fetchImpl
  );
}

export async function postLocationUpdate(
  baseUrl: string,
  roomId: string,
  sessionToken: string,
  payload: z.input<typeof LocationUpdatePayloadSchema>,
  fetchImpl: typeof fetch = fetch
): Promise<HttpLocationUpdateResponse> {
  const validated = LocationUpdatePayloadSchema.parse(payload);
  return requestJson(
    baseUrl,
    `/api/v1/trips/${encodeURIComponent(roomId)}/location`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(validated),
    },
    HttpLocationUpdateResponseSchema,
    fetchImpl
  );
}

export async function deleteLocation(
  baseUrl: string,
  roomId: string,
  sessionToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<HttpLocationStopResponse> {
  return requestJson(
    baseUrl,
    `/api/v1/trips/${encodeURIComponent(roomId)}/location`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${sessionToken}` },
    },
    HttpLocationStopResponseSchema,
    fetchImpl
  );
}

export async function endTrip(
  baseUrl: string,
  roomId: string,
  sessionToken: string,
  action: "COMPLETE" | "KILL",
  fetchImpl: typeof fetch = fetch
): Promise<z.infer<typeof EndTripResponseSchema>> {
  const body = EndTripBodySchema.parse({ action });
  return requestJson(
    baseUrl,
    `/api/v1/trips/${encodeURIComponent(roomId)}/end`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(body),
    },
    EndTripResponseSchema,
    fetchImpl
  );
}

export async function leaveTrip(
  baseUrl: string,
  roomId: string,
  participantId: string,
  sessionToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<z.infer<typeof RemoveParticipantResponseSchema>> {
  return requestJson(
    baseUrl,
    `/api/v1/trips/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(participantId)}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${sessionToken}` },
    },
    RemoveParticipantResponseSchema,
    fetchImpl
  );
}
