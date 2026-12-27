---
trigger: always_on
description: "Non-negotiable anti-stalking, Safe Trip 192-bit token, Kill Room, and ephemeral privacy rules."
---
# Security & Anti-Stalking Rules

1. **Safe Trip Short-Code Ban (ADR-007):** `SAFE_TRIP` rooms MUST NEVER generate or accept 6-character short codes. Enforced in API validation AND PostgreSQL `CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL)`.
2. **192-Bit Cryptographic Invites:** Generate invite tokens with `crypto.randomBytes(24)` (base64url) and store ONLY keyed HMAC-SHA256 digests in `trip_invites.token_digest`. Never store or log raw invite tokens.
3. **Server-Authoritative Identity:** Derive `participantId`, `roomId`, and `role` solely from verified session JWTs (`aud: "rastalive:participant"`). Never trust client-supplied `participantId`, `roomId`, or `role` in REST or Socket.IO payloads.
4. **Viewer Transparency:** Travelers MUST see server-verified live viewer presence (`viewerCount` and guardian names in `SAFE_TRIP`). Never hide connected viewers.
5. **Atomic Kill Room:** `POST /api/v1/trips/:id/end` with `{ "action": "KILL" }` MUST atomically mark `trip_rooms.status = 'KILLED'`, revoke all `trip_invites`, reject new joins/reconnects, disconnect sockets, delete `live_locations`, `road_flares`, and `guide_waypoints`, and broadcast `trip:killed`.
6. **Zero Coordinates or Tokens in Logs:** Redact `lat`, `lng`, invite URLs, and bearer tokens from application logs and `room_audit_events`.
7. **Membership (ADR-015):** tokens only in URL fragments/bodies; server derives role from invite purpose; removal rotates code and general link.
8. **Purge & RLS (ADR-017/019):** one `purgeRoom()` for kill/complete/expiry; location UPSERT guarded on BOTH active/unexpired room AND `JOINED` participant status; RLS stays enabled.
