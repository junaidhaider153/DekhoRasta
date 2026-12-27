# Security & Anti-Stalking Policy — RastaLive

## Threat Model Priorities
RastaLive handles real-time physical location coordinates of travelers, families, and solo commuters. The highest-severity security failures are:
1. **Room Enumeration / Unauthorized Stalking:** Guessing a short code to view someone's live location.
2. **Silent Background Observation:** A viewer watching a traveler's live position without the traveler knowing.
3. **Cross-Room Leakage:** One room's Socket.IO channel or API query accessing another room's coordinates or flares.
4. **Post-Kill Persistence:** A revoked or expired link continuing to stream coordinates or allowing socket reconnection.
5. **Over-Retention / Location History Leakage:** Storing permanent GPS breadcrumb trails or leaking precise coordinates into server logs.

## Security Invariants Enforced in Code & Database
- **Safe Trip Short-Code Ban:** Enforced by API validation AND PostgreSQL `CHECK (mode <> 'SAFE_TRIP' OR short_code IS NULL)`.
- **192-Bit Cryptographic Invite Tokens:** Stored strictly as keyed HMAC-SHA256 digests in `trip_invites.token_digest`; raw tokens are never stored or logged.
- **Server-Derived Identity:** Participant ID, room ID, and role are read exclusively from signed session JWTs.
- **Visible Viewer List:** Travelers see server-verified active viewers in real time.
- **Atomic Kill Room:** Marks room `KILLED`, revokes all invites/sessions, disconnects sockets, deletes `live_locations`, `road_flares`, and `guide_waypoints` from the active DB, and broadcasts `trip:killed`. *(Note: database backups/WAL retention are separately disclosed in privacy docs.)*
- **Zero Coordinates in Logs:** Application logs and `room_audit_events` MUST redact `lat`, `lng`, tokens, and invite URLs.

- **Fragment-only tokens, server-derived roles, credential rotation on removal** (ADR-015).
- **Row Level Security** on every table (ADR-019).
- **Object-level checks** on every flare, pin and participant id; short code visible to the creator only.

## Reporting a Vulnerability
Report security or anti-stalking vulnerabilities privately to maintainers before opening a public issue, with reproduction steps and affected module (`apps/api`, `apps/web`, `apps/mobile-sender`, or `database/`).
