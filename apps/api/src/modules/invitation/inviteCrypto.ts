import crypto from "node:crypto";

export const DEFAULT_SHORT_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const DEFAULT_SHORT_CODE_LENGTH = 6;
export const DEFAULT_INVITE_TOKEN_BYTES = 24; // 192-bit cryptographic entropy

/**
 * Generates a 192-bit (24-byte) URL-safe cryptographic invite token.
 * NEVER store or log this plaintext token — store only its HMAC-SHA256 digest.
 */
export function generateInviteToken(byteLength = DEFAULT_INVITE_TOKEN_BYTES): string {
  if (!Number.isInteger(byteLength) || byteLength < 24) {
    throw new Error("Invite tokens require at least 24 bytes (192 bits) of entropy.");
  }
  return crypto.randomBytes(byteLength).toString("base64url");
}

/**
 * Computes keyed HMAC-SHA256 digest (hex) for database storage in trip_invites.token_digest.
 */
export function computeInviteTokenDigest(rawToken: string, hmacSecret: string): string {
  if (!rawToken || !hmacSecret) {
    throw new Error("Token and HMAC secret are required.");
  }
  return crypto.createHmac("sha256", hmacSecret).update(rawToken, "utf8").digest("hex");
}

/**
 * Timing-safe verification of a plaintext invite token against a stored hex HMAC-SHA256 digest.
 */
export function verifyInviteTokenDigest(
  rawToken: string,
  expectedDigestHex: string,
  hmacSecret: string
): boolean {
  if (!rawToken || !expectedDigestHex || !hmacSecret) {
    return false;
  }
  const actualHex = computeInviteTokenDigest(rawToken, hmacSecret);
  const actualBuf = Buffer.from(actualHex, "utf8");
  const expectedBuf = Buffer.from(expectedDigestHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Generates an unbiased short lookup code from the authoritative unambiguous alphabet (excludes 0/O, 1/I).
 */
export function generateShortCode(
  alphabet = DEFAULT_SHORT_CODE_ALPHABET,
  length = DEFAULT_SHORT_CODE_LENGTH
): string {
  if (alphabet.length < 16 || alphabet.length > 256) {
    throw new Error("Short code alphabet length must be between 16 and 256.");
  }
  if (!Number.isInteger(length) || length < 6 || length > 12) {
    throw new Error("Short code length must be between 6 and 12.");
  }

  const maxUnbiased = 256 - (256 % alphabet.length);
  let code = "";
  while (code.length < length) {
    const bytes = crypto.randomBytes(length * 2);
    for (const byte of bytes) {
      if (byte >= maxUnbiased) continue;
      const ch = alphabet[byte % alphabet.length];
      if (ch !== undefined) {
        code += ch;
        if (code.length === length) break;
      }
    }
  }
  return code;
}

export function normalizeShortCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * Builds the invite URL with the token placed strictly in the URL fragment (`#t=`)
 * so browsers never transmit it in HTTP requests or referrer headers (ADR-015).
 */
export function buildInviteUrl(publicWebUrl: string, rawToken: string): string {
  const base = publicWebUrl.trim().replace(/\/+$/, "");
  return `${base}/join#t=${encodeURIComponent(rawToken)}`;
}
