import crypto from "node:crypto";
import {
  CreateInviteBodySchema,
  CreateTripResponseSchema,
  ListInvitesResponseSchema,
  RevokeInviteResponseSchema,
} from "@rastalive/contracts";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  TripPolicyConfigSchema,
  loadAppConfig,
  loadEnvConfig,
  loadGeospatialConfig,
  loadTripPolicyConfig,
} from "../../config";
import {
  buildInviteUrl,
  computeInviteTokenDigest,
  generateInviteToken,
  generateShortCode,
  normalizeShortCode,
  verifyInviteTokenDigest,
} from "../invitation/inviteCrypto";
import {
  PARTICIPANT_JWT_AUDIENCE,
  signParticipantJwt,
  verifyParticipantJwt,
} from "../participant/sessionJwt";
import { deriveRoleFromInvitePurpose } from "./tripRoomService";

const VALID_ENV = {
  NODE_ENV: "test",
  PORT: "4000",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/db",
  SESSION_JWT_SECRET: "a".repeat(64),
  INVITE_HMAC_SECRET: "b".repeat(64),
  CORS_ORIGIN: "https://dekhorasta.vercel.app/",
  PUBLIC_WEB_URL: "https://dekhorasta.vercel.app/",
};

describe("Fail-fast config loader (T1.2)", () => {
  it("loads authoritative YAML policies and valid env vars cleanly", () => {
    const cfg = loadAppConfig(VALID_ENV);
    expect(cfg.env.corsOrigin).toBe("https://dekhorasta.vercel.app");
    expect(cfg.env.publicWebUrl).toBe("https://dekhorasta.vercel.app");
    expect(cfg.tripPolicy.room.enabled_modes).toEqual(["CONVOY", "GUIDE_ME"]);
    expect(cfg.tripPolicy.room.enabled_modes).not.toContain("SAFE_TRIP");
    expect(cfg.tripPolicy.room.short_code_allowed_modes).not.toContain("SAFE_TRIP");
    expect(cfg.tripPolicy.credentials.jwt_algorithm).toBe("HS256");
    expect(cfg.geospatial.freshness_ui_thresholds_sec.live_max_sec).toBe(15);
  });

  it("fails fast on missing required env vars, short secrets, or placeholder secrets", () => {
    expect(() => loadEnvConfig({ ...VALID_ENV, DATABASE_URL: "" })).toThrow();
    expect(() => loadEnvConfig({ ...VALID_ENV, SESSION_JWT_SECRET: "too-short" })).toThrow();
    expect(() =>
      loadEnvConfig({
        ...VALID_ENV,
        INVITE_HMAC_SECRET: "replace-with-at-least-32-bytes-random-hex",
      })
    ).toThrow();
    expect(() => loadEnvConfig({ ...VALID_ENV, CORS_ORIGIN: "not-a-url" })).toThrow();
  });

  it("rejects SAFE_TRIP in short_code_allowed_modes and ambiguous chars in short_code_alphabet", () => {
    const realPolicy = loadTripPolicyConfig();
    expect(loadGeospatialConfig().mapping.fallback_renderer).toBe("list_view");

    expect(() =>
      TripPolicyConfigSchema.parse({
        ...realPolicy,
        room: {
          ...realPolicy.room,
          short_code_allowed_modes: ["CONVOY", "SAFE_TRIP"],
        },
      })
    ).toThrow();

    expect(() =>
      TripPolicyConfigSchema.parse({
        ...realPolicy,
        room: {
          ...realPolicy.room,
          short_code_alphabet: "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
        },
      })
    ).toThrow();
  });
});

describe("Participant JWT (jose HS256)", () => {
  const secret = "s".repeat(64);
  const participantId = crypto.randomUUID();
  const roomId = crypto.randomUUID();

  it("signs and verifies valid HS256 participant tokens", async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const token = await signParticipantJwt(
      { participantId, roomId, role: "CREATOR", expiresAt },
      secret
    );
    const claims = await verifyParticipantJwt(token, secret);
    expect(claims).toEqual({ participantId, roomId, role: "CREATOR" });
  });

  it("rejects tampered tokens, wrong secret, wrong audience, wrong algorithm, and expired tokens", async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const token = await signParticipantJwt(
      { participantId, roomId, role: "TRAVELER", expiresAt },
      secret
    );

    // Tampered payload
    const parts = token.split(".");
    const tampered = `${parts[0]}.${parts[1]}x.${parts[2]}`;
    await expect(verifyParticipantJwt(tampered, secret)).rejects.toThrow();

    // Wrong secret
    await expect(verifyParticipantJwt(token, "z".repeat(64))).rejects.toThrow();

    // Wrong audience
    const wrongAudToken = await new SignJWT({ roomId, role: "TRAVELER" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(participantId)
      .setAudience("wrong:audience")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(secret));
    await expect(verifyParticipantJwt(wrongAudToken, secret)).rejects.toThrow();

    // Wrong algorithm (HS384 rejected because only HS256 is permitted)
    const wrongAlgToken = await new SignJWT({ roomId, role: "TRAVELER" })
      .setProtectedHeader({ alg: "HS384" })
      .setSubject(participantId)
      .setAudience(PARTICIPANT_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(secret));
    await expect(verifyParticipantJwt(wrongAlgToken, secret)).rejects.toThrow();

    // Expired token
    const expiredToken = await signParticipantJwt(
      {
        participantId,
        roomId,
        role: "TRAVELER",
        expiresAt: new Date(Date.now() - 10_000),
      },
      secret
    );
    await expect(verifyParticipantJwt(expiredToken, secret)).rejects.toThrow();
  });
});

describe("Invite tokens, HMAC-SHA256 digests, unambiguous short codes & role derivation", () => {
  const hmacSecret = "h".repeat(64);

  it("generates 192-bit base64url invite tokens and verifies HMAC-SHA256 digests in timing-safe manner", () => {
    const tokenA = generateInviteToken(24);
    const tokenB = generateInviteToken(24);
    expect(tokenA.length).toBe(32); // 24 bytes base64url = 32 chars
    expect(tokenA).not.toBe(tokenB);

    const digest = computeInviteTokenDigest(tokenA, hmacSecret);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyInviteTokenDigest(tokenA, digest, hmacSecret)).toBe(true);
    expect(verifyInviteTokenDigest(tokenB, digest, hmacSecret)).toBe(false);
    expect(verifyInviteTokenDigest(tokenA, digest, "w".repeat(64))).toBe(false);
    expect(verifyInviteTokenDigest(tokenA, "short-digest", hmacSecret)).toBe(false);

    const url = buildInviteUrl("https://dekhorasta.vercel.app/", tokenA);
    expect(url).toBe(`https://dekhorasta.vercel.app/join#t=${encodeURIComponent(tokenA)}`);
    expect(url).not.toContain("?t=");
  });

  it("generates 6-char short codes strictly excluding 0/O and 1/I per trip_policy.yaml and normalizes input", () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateShortCode();
      expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
      expect(code).not.toMatch(/[0O1I]/);
    }
    expect(normalizeShortCode("  k7m4p9  ")).toBe("K7M4P9");
  });

  it("derives role strictly from invite purpose without client escalation", () => {
    expect(deriveRoleFromInvitePurpose("GUIDE_JOIN", "VIEWER")).toBe("GUIDE");
    expect(deriveRoleFromInvitePurpose("GUIDE_JOIN", "TRAVELER")).toBe("GUIDE");
    expect(deriveRoleFromInvitePurpose("SAFE_TRIP_GUARDIAN", "TRAVELER")).toBe("GUARDIAN");
    expect(deriveRoleFromInvitePurpose("GENERAL_JOIN", "VIEWER")).toBe("VIEWER");
    expect(deriveRoleFromInvitePurpose("GENERAL_JOIN", "TRAVELER")).toBe("TRAVELER");
  });

  it("validates T2.3 invitation list, revoke, and guardian label contract schemas without leaking digests", () => {
    // Label trims cleanly and rejects whitespace-only or >40 char labels.
    expect(
      CreateInviteBodySchema.parse({
        purpose: "SAFE_TRIP_GUARDIAN",
        label: "  Abbu  ",
      }).label
    ).toBe("Abbu");
    expect(
      CreateInviteBodySchema.safeParse({
        purpose: "SAFE_TRIP_GUARDIAN",
        label: "   ",
      }).success
    ).toBe(false);
    expect(
      CreateInviteBodySchema.safeParse({
        purpose: "SAFE_TRIP_GUARDIAN",
        label: "A".repeat(41),
      }).success
    ).toBe(false);

    // ListInvitesResponseSchema strips any unexpected secret fields (tokenDigest / rawToken).
    const nowIso = new Date().toISOString();
    const roomId = crypto.randomUUID();
    const inviteId = crypto.randomUUID();
    const parsedList = ListInvitesResponseSchema.parse({
      roomId,
      invitations: [
        {
          id: inviteId,
          roomId,
          purpose: "SAFE_TRIP_GUARDIAN",
          label: "Guardian A",
          status: "ACTIVE",
          useLimit: 1,
          useCount: 0,
          createdAt: nowIso,
          expiresAt: nowIso,
          revokedAt: null,
          joinedParticipants: [],
          tokenDigest: "SHOULD_BE_STRIPPED",
          rawToken: "SHOULD_BE_STRIPPED",
        },
      ],
    });
    const serialized = JSON.stringify(parsedList);
    expect(serialized).not.toContain("SHOULD_BE_STRIPPED");
    expect(serialized).not.toContain("tokenDigest");

    // RevokeInviteResponseSchema validates cleanly.
    const parsedRevoke = RevokeInviteResponseSchema.parse({
      inviteId,
      revokedAt: nowIso,
      removedParticipantIds: [crypto.randomUUID()],
    });
    expect(parsedRevoke.removedParticipantIds).toHaveLength(1);

    // CreateTripResponseSchema allows inviteUrl: null for SAFE_TRIP.
    expect(
      CreateTripResponseSchema.shape.inviteUrl.safeParse(null).success
    ).toBe(true);
  });
});
