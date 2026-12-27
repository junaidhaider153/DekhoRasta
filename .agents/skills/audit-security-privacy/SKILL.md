---
name: audit-security-privacy
description: "Adversarial security & anti-stalking audit: verifies Safe Trip short-code ban, 192-bit HMAC tokens, Kill Room purge, cross-room isolation, and log redaction."
---
# /audit-security-privacy — Anti-Stalking & Privacy Audit

Inspect `apps/api/`, `database/`, and `packages/contracts/` against `AGENTS.md`:
1. Confirm `SAFE_TRIP` rooms reject short codes in BOTH API Zod validation AND PostgreSQL `CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL)`.
2. Confirm raw invite tokens are never stored in DB or logged (only HMAC-SHA256 digests in `trip_invites.token_digest`).
3. Confirm cross-room isolation: a participant JWT for Room A returns `403` on Room B REST endpoints and Socket.IO joins.
4. Confirm Kill Room atomically revokes invites, disconnects sockets, deletes `live_locations`, `road_flares`, and `guide_waypoints`, and blocks reconnects.
5. Confirm no `location_history` table exists and no logger prints `lat`, `lng`, or bearer tokens.
Report pass/fail per check and fix any violation before commit.
