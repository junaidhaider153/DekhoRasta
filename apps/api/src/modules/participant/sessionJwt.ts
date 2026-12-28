import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { ParticipantRoleSchema, type ParticipantRole } from "@rastalive/contracts";

export const PARTICIPANT_JWT_AUDIENCE = "rastalive:participant";
export const PARTICIPANT_JWT_ALGORITHM = "HS256";

const VerifiedClaimsSchema = z.object({
  sub: z.string().uuid(),
  roomId: z.string().uuid(),
  role: ParticipantRoleSchema,
});

export interface ParticipantJwtClaims {
  participantId: string;
  roomId: string;
  role: ParticipantRole;
}

export interface SignParticipantJwtInput extends ParticipantJwtClaims {
  expiresAt: Date;
  maxTtlHours?: number;
}

function encodeSecret(secret: string): Uint8Array {
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_JWT_SECRET must be at least 32 characters.");
  }
  return new TextEncoder().encode(secret);
}

/**
 * Signs a participant session JWT strictly with HS256 and aud="rastalive:participant",
 * bounded by min(now + maxTtlHours, room.expiresAt).
 */
export async function signParticipantJwt(
  input: SignParticipantJwtInput,
  secret: string
): Promise<string> {
  const maxTtlHours = input.maxTtlHours ?? 24;
  const maxExpMs = Date.now() + maxTtlHours * 60 * 60 * 1000;
  const effectiveExpMs = Math.min(input.expiresAt.getTime(), maxExpMs);
  const expUnixSec = Math.floor(effectiveExpMs / 1000);

  return new SignJWT({
    roomId: input.roomId,
    role: input.role,
  })
    .setProtectedHeader({ alg: PARTICIPANT_JWT_ALGORITHM })
    .setSubject(input.participantId)
    .setAudience(PARTICIPANT_JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(expUnixSec)
    .sign(encodeSecret(secret));
}

/**
 * Verifies a participant session JWT strictly requiring HS256 and aud="rastalive:participant".
 */
export async function verifyParticipantJwt(
  token: string,
  secret: string
): Promise<ParticipantJwtClaims> {
  const { payload } = await jwtVerify(token, encodeSecret(secret), {
    algorithms: [PARTICIPANT_JWT_ALGORITHM],
    audience: PARTICIPANT_JWT_AUDIENCE,
  });

  const parsed = VerifiedClaimsSchema.parse({
    sub: payload.sub,
    roomId: payload.roomId,
    role: payload.role,
  });

  return {
    participantId: parsed.sub,
    roomId: parsed.roomId,
    role: parsed.role,
  };
}
