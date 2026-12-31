# Technical Design Document (TDD) — RastaLive

**Document Version:** 1.3 | **Date:** 2026-12-22 | **Status:** Implementation blueprint  
**Purpose:** Concrete modular monolith structure, Socket.IO gateway design, dual-delivery persistence, Kill Room transaction, MapLibre glide renderer, and Phase 2 native sender integration.

---

## 1. Monorepo Structure & Module Responsibilities

```text
rastalive/
├── apps/
│   ├── web/                              # Next.js >=16.5.3 (App Router, React 19, Tailwind, MapLibre v6.23)
│   │   └── src/
│   │       ├── app/
│   │       │   ├── page.tsx                      # Landing + Create Room / Join Code + Simulator (after launch)
│   │       │   ├── poc/map/page.tsx              # Phase 0 minimal 2-phone geo-sync & WebGL FPS PoC
│   │       │   ├── join/page.tsx                 # Preview + join; reads #t= or #c= fragment
│   │       │   └── trip/[roomId]/page.tsx        # Live Map Workspace (Convoy / Guide-Me / Guardian View)
│   │       ├── lib/
│   │       │   ├── apiClient.ts                  # Typed REST client validating with @rastalive/contracts
│   │       │   ├── socketClient.ts               # Authenticated Socket.IO + backoff + trip:resync
│   │       │   ├── geoTracker.ts                 # watchPosition + 50m/80m gate + adaptive 3s/5s/10s + WakeLock
│   │       │   └── simulator.ts                  # 3-car M-2 motorway demo generator (DEMO badged, after launch)
│   │       └── components/
│   │           ├── LiveTripMap.tsx               # Single MapLibre GL instance + rAF glide markers + route layer
│   │           ├── FlareBar.tsx                  # 1-Tap Road Flares + sending/sent/failed states, resolve
│   │           ├── GuidePinDrawer.tsx            # Guide-Me tap-to-drop pin UI (max 3, <=40 chars)
│   │           ├── ViewerTransparencyPill.tsx    # Live viewer count/list + 1-tap Kill Room confirmation
│   │           └── EmergencySheet.tsx            # Phase 2 Pakistan 15/1122/130 + Copy GPS helper
│   ├── api/                              # Express 5 + Socket.IO 4.8 + Prisma 7 + PostGIS modular monolith
│   │   └── src/
│   │       ├── server.ts                         # HTTP server + Express 5 + Socket.IO + graceful shutdown
│   │       ├── config/                           # Zod env loader + YAML policy loader (configs/*.yaml)
│   │       ├── db/prisma.ts                      # Prisma 7 + @prisma/adapter-pg client singleton
│   │       ├── middleware/                       # authSession, rateLimiter, errorHandler, redactLogger
│   │       └── modules/
│   │           ├── trip-room/                    # Room lifecycle, mode rules, Kill Room, TTL expiry job
│   │           ├── participant/                  # Ephemeral identity, roles, presence, removal
│   │           ├── invitation/                   # 192-bit HMAC digests, 6-char lookup codes, revocation
│   │           ├── location/                     # Accuracy/clock gate, rate limiter, guarded per-update live_locations UPSERT
│   │           ├── realtime/                     # Socket.IO auth, room channels, trip:resync delta handler
│   │           ├── flare/                        # Durable RoadFlare persistence, idempotency, resolve (receipts after launch)
│   │           ├── guide-waypoint/               # Temporary pins (max 3 active), TTL expiry
│   │           ├── routing/                      # Optional cached OSRM/Valhalla proxy + fallback
│   │           ├── guardian/                     # Phase 2 PostGIS off-route/stop/signal anomaly evaluator
│   │           └── security/                     # Redacted room_audit_events writer
│   └── mobile-sender/                    # Phase 2 Expo / React Native companion sender (expo-location)
├── packages/
│   └── contracts/src/                    # Shared Zod 4 schemas, Socket.IO event maps, pure Haversine helpers
├── database/
│   ├── prisma/schema.prisma              # Prisma 7 schema (URL in /prisma.config.ts)
│   └── sql/001_postgis_and_invariants.sql
├── configs/                              # trip_policy.yaml, geospatial.yaml, agent.yaml
├── scripts/                              # check_consistency.mjs, embed_invariants.mjs, init_db.mjs
└── tests/                                # unit/, integration/, e2e/  (load = scripts/fake_drivers.mjs)
```

---

## 2. Core Component Designs

### 2.1 Location Ingress & Guarded Per-Update UPSERT (`modules/location/locationService.ts`)

```text
On Socket.IO `location:update` or headless HTTP `POST /api/v1/trips/:id/location`
(participantId, roomId, role derived strictly from JWT; serialized per participant via promise queue):
1. Verify role in ['CREATOR', 'TRAVELER'] (VIEWER / GUARDIAN / GUIDE-only cannot emit locations -> FORBIDDEN). In GUIDE_ME mode, CREATOR may either guide without sharing GPS or opt in to share GPS.
2. Validate payload with `LocationUpdatePayloadSchema` (Zod 4).
3. Enforce per-participant sliding-window rate limit (max 6 updates per 10s; clients also apply 3s/5s/10s adaptive cadence).
4. Sequence & clock check: reject if `sequence <= lastAccepted.sequence` or `capturedAt > now + 30s`.
5. Inside a Prisma transaction, lock BOTH `trip_rooms r` and `trip_participants p` with `FOR SHARE OF r, p`:
   - Verify room is CREATED, ACTIVE, or ALERTED and `expires_at > NOW()` (else TRIP_ENDED).
   - Verify participant is `JOINED` (else PARTICIPANT_REMOVED).
6. Accuracy & plausibility gate (`classifyAccuracy`):
   - No previous point: reject `heartbeatOnly: true`; accept first fix up to 500m (badged approximate if > 80m).
   - Subsequent fix with `accuracyM > 80` or `heartbeatOnly`: keep existing PostGIS `geom`, coordinates, and `captured_at`, while refreshing `received_at` and `sequence`.
7. Directly UPSERT the single rolling `live_locations` row (setting both `lat/lng` and PostGIS
   `ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography`) and update `trip_participants.last_seen_at = NOW()`
   on every accepted update (ADR-029 — no separate periodic DB checkpoint cache; zero location history table).
8. After COMMIT, broadcast `trip:location` to `room:<roomId>` (`socket.to(...)` for Socket.IO or `io.to(...)`
   for headless HTTP ingest) with server-attached `receivedAt`, and evaluate `SAFE_TRIP` anomalies asynchronously.

The guarded UPSERT pairs `FOR SHARE OF r, p` with `FOR UPDATE` in `purgeRoom()` and participant removal
so a concurrent Kill, Expiry, Leave, or Remove cannot be undone:
INSERT INTO live_locations (...)
SELECT ...
FROM trip_rooms r
JOIN trip_participants p ON p.room_id = r.id
WHERE r.id = $roomId
  AND r.status IN ('CREATED', 'ACTIVE', 'ALERTED')
  AND r.expires_at > NOW()
  AND p.id = $participantId
  AND p.status = 'JOINED'
FOR SHARE OF r, p
ON CONFLICT (participant_id) DO UPDATE SET ...;

`location:stop` / `DELETE /api/v1/trips/:id/location`: delete the caller's `live_locations` row
under `FOR SHARE OF r, p`, clear in-memory anomaly tracking, and emit `trip:location-cleared`.
Per-participant promise serialization guarantees a slow UPSERT cannot land after the delete.
```

---

### 2.2 Durable Road Flare & Receipt Flow (`modules/flare/flareService.ts`)

Because Socket.IO delivery is at-most-once, Road Flares MUST follow durable write-before-ack semantics:
```text
1. Client queues flare locally (`LOCAL_PENDING`) with UUID `idempotencyKey` and sends `roadflare:create` with Socket.IO ack callback.
2. Server validates payload (`RoadFlareCreatePayloadSchema`) & participant membership.
3. Server checks idempotency (`UNIQUE (participant_id, idempotency_key)`; guide pins use `UNIQUE (created_by_id, idempotency_key)`):
   - If already persisted, return `{ ok: true, flareId: existing.id }` without duplicating.
4. Server INSERTs `road_flares` row (`status = 'ACTIVE'`, `expires_at = NOW() + 15 min` (60 for EMERGENCY)) and increments `trip_rooms.version`.
5. ONLY AFTER PostgreSQL COMMIT:
   - Invoke ack callback `{ ok: true, flareId }` -> client transitions flare to `ACCEPTED`.
   - Broadcast `roadflare:created` to `room:<roomId>`.
6. `roadflare:resolve` (sender or creator, same room): set `status = 'RESOLVED'`, emit `roadflare:resolved`.
7. [After launch, P1.2] Recipient clients emit `roadflare:receipt { eventId: flareId, kind: 'DELIVERED' }` automatically on render, and `kind: 'ACKNOWLEDGED'` when user taps "Got it".
8. [After launch, P1.2] Server checks the flare is in the caller's room, UPSERTs `event_receipts (event_id, participant_id)` and emits `roadflare:status` counts.
9. Disconnected clients recovering via `trip:resync` receive all `ACTIVE` flares and pins directly from PostgreSQL.
```

---

### 2.3 Atomic Purge (`modules/trip-room/purgeRoom.ts`)

Kill, Complete and TTL expiry all call one function, so they cannot drift apart.

```text
1. Kill/Complete: caller role is CREATOR (or TRAVELER in SAFE_TRIP).
2. BEGIN
   a. SELECT * FROM trip_rooms WHERE id = $roomId FOR UPDATE;
   b. SET status = KILLED | COMPLETED | EXPIRED; short_code, destination_*, route_geojson = NULL; title = 'Ended trip'.
   c. Revoke all trip_invites (digests stay so old links get 410).
   d. DELETE live_locations, road_flares, guide_waypoints, safety_alerts, and event_receipts of this room's participants.
   e. Set participant display_name = 'Former member', vehicle_info = NULL.
   f. INSERT room_audit_events (action, no coordinates or names).
3. COMMIT
4. Evict the in-memory cache, emit trip:killed or trip:ended, disconnectSockets(true).
5. Sweeper (every 60s and at boot): expire overdue rooms; release never-connected non-creator seats after `room.never_connected_release_minutes` (10 min, locking rooms before participants with `FOR UPDATE`); hard-delete rooms ended > 24h ago (cascade).
```

Expiry is also checked on every request; never rely on the sweeper alone.

### 2.3a Sessions, Roles and Membership

- **Join:** short code → `TRAVELER`/`VIEWER`. `GENERAL_JOIN` link → `TRAVELER`/`VIEWER`. `GUIDE_JOIN` link → `GUIDE`. `SAFE_TRIP_GUARDIAN` link → `GUARDIAN`. Store `invite_id`.
- **Capacity:** count and insert while holding `FOR UPDATE` on the room row (senders and viewers have separate caps). Guide pin limit is checked under the same lock.
- **Short code visibility:** `snapshot.shortCode` is filled only for the creator, so viewers cannot re-share write access.
- **Remove:** lock participant row `FOR UPDATE`, set `status = 'REMOVED'`, delete their `live_locations` row, disconnect `participant:<id>`, revoke general invites, issue a new short code and invite link, and return `RemoveParticipantResponseSchema` (`rotatedInvite`) to the creator.
- **Revoke one invite:** also remove the participants whose `invite_id` matches.
- **Leave:** lock participant row `FOR UPDATE`, set `status = 'LEFT'`, delete their `live_locations` row, disconnect their socket, and return `{ removedParticipantId, action: 'LEFT', rotatedInvite: null }`. If the creator leaves, the room runs until TTL; the UI offers Kill first.
- **Presence:** newly created/joined participants start offline (`isOnline: false`) until a Socket.IO connection attaches; a participant is online while at least one of their sockets is connected, `resetPresence()` clears stale online flags on server boot, and non-creator seats that never connect or send a fix are released by the sweeper after `room.never_connected_release_minutes` (`10` minutes in `configs/trip_policy.yaml`).

---

### 2.4 MapLibre Glide Renderer (`apps/web/src/components/LiveTripMap.tsx`)

- **Two ages per marker:** connection badge from `receivedAt`; if `capturedAt` is older than 60s, grey the marker and show `GPS not updating · position 3 min old`.
- **Single Map Instance:** Initialize one `Map` (`maplibre-gl` v6 used directly; see `CLIENT_SPEC.md` §5) per session pointing to `NEXT_PUBLIC_MAP_STYLE_URL`.
- **Smooth Glide Without Falsifying Freshness:** Interpolate each vehicle marker's visual `(lat, lng)` over the expected update window (~2.5s–3s) via `requestAnimationFrame` (respecting `prefers-reduced-motion`). Always render the **true server `receivedAt` age** on the freshness pill (`LIVE`, `WEAK_SIGNAL`, `STALE`) — never mask stale data with fake movement.
- **Heading Arrow Hygiene:** Render directional chevron ONLY when `speedMps >= 1.5` and `headingDeg !== null`; otherwise render an omnidirectional vehicle dot.
- **Guide-Me Pin Placement:** When active user has `role === 'GUIDE'` (or `CREATOR` in `GUIDE_ME`), tapping the map opens a compact inline sheet (`<= 40` char quick presets like *"Turn left here"*, *"Blue gate"*, *"Park here"* + custom input), enforcing the server's max-3-active-pins guardrail.

---

### 2.5 Phase 2 Native Companion Sender (`apps/mobile-sender/`)

- Built as a thin Expo Development Build (`expo-location` + `expo-task-manager`) sharing `@rastalive/contracts`.
- Registers `TaskManager.defineTask("RASTALIVE_BG_LOCATION", ...)` at module top level; batches/filters fixes through the exact same adaptive policy and sends HTTPS/Socket.IO updates to `apps/api` using the traveler's session JWT.
- Displays a persistent Android foreground notification (`"RastaLive Safe Trip active — tap to pause or kill link"`) and explicitly advises users not to force-swipe the app closed while traveling.
