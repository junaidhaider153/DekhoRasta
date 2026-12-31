# API & Real-Time Event Contract — DekhoRasta

**Document Version:** 2.0 | **Date:** 2027-01-01  
**Shared Runtime Schemas:** `packages/contracts/src/schemas.ts`, `packages/contracts/src/events.ts`  
**Base URL:** `/api/v1` (Express 5) | **Realtime Transport:** Socket.IO 4.8.4 (authenticated handshake)

---

## 1. Global Conventions, Auth & Error Envelope

* **Authentication:** Every authenticated room endpoint uses a short-lived HS256 JWT (`Authorization: Bearer <sessionToken>`, `aud: "rastalive:participant"`) containing `{ sub: participantId, roomId, role }`. The server NEVER trusts client-supplied `participantId`, `roomId`, or `role`, and rejects cross-room requests with `403 FORBIDDEN` before touching another room's data.
* **Idempotency:** Durable mutating socket events (`roadflare:create`, `guidepin:create`) MUST include a client-generated UUID `idempotencyKey`.
* **HTTP Rate Limits (`configs/trip_policy.yaml`):**
  * `POST /api/v1/trips`: `10/min/IP` (`create_trip_per_ip_per_minute`) AND `30/hour/IP` (`create_trip_per_ip_per_hour`).
  * `POST /api/v1/trips/preview` & `POST /api/v1/trips/join`: `30/min/IP` (`join_trip_per_ip_per_minute`), plus `20/min/IP` per-IP short-code lookup cap and a `100/min` global failed short-code circuit breaker.
  * Authenticated room actions (`GET /state`, `POST /end`, `DELETE /participants/:pid`, `/invitations`, `PUT /route`, `POST /alerts/:alertId/ack`, `/push-subscriptions`, `POST|DELETE /location`): `60/min/IP` (`2 × join_trip_per_ip_per_minute`).
* **Standard Error Envelope (`ErrorEnvelopeSchema`):**
```json
{
  "error": {
    "code": "SHORT_CODE_FORBIDDEN",
    "message": "Safe Trip rooms require a private cryptographic invite link and do not support short codes.",
    "details": { "mode": "SAFE_TRIP" }
  }
}
```
Codes: `VALIDATION_ERROR` (400), `UNAUTHORIZED` (401), `FORBIDDEN` (403), `TRIP_NOT_FOUND` (404), `TRIP_ENDED` (410), `SHORT_CODE_FORBIDDEN` (400/403), `MODE_NOT_AVAILABLE` (403), `INVITE_INVALID` (401), `PARTICIPANT_REMOVED` (403), `ROOM_CAPACITY_REACHED` (409), `PIN_LIMIT_REACHED` (409), `RATE_LIMITED` (429), `ROUTING_UNAVAILABLE` (503), `INTERNAL_ERROR` (500).

---

## 2. REST API Endpoint Reference (`/api/v1`)

| Method & Route | Authorization | Purpose |
| :--- | :--- | :--- |
| `GET /health/live` *(no `/api/v1` prefix)* | Public / Internal | Process liveness probe (`200 OK`). |
| `GET /health/ready` *(no `/api/v1` prefix)* | Public / Internal | PostgreSQL + PostGIS connectivity readiness probe (`200 OK` or `503`). |
| `POST /api/v1/trips` | Public (`10/min/IP` & `30/hour/IP`) | Create trip room (`CONVOY`, `GUIDE_ME`, or `SAFE_TRIP`); returns `201` (`CreateTripResponseSchema`: `roomId`, `participantId`, `sessionToken`, `shortCode`, `inviteUrl`, initial `TripSnapshot`). For `CONVOY`/`GUIDE_ME`, `inviteUrl` is a 192-bit fragment URL (`/join#t=...`) and `shortCode` is a 6-char code; for `SAFE_TRIP`, both `shortCode` and `inviteUrl` are strictly `null` (per-guardian links are issued via `POST /invitations`). Modes not in `enabled_modes` return `403 MODE_NOT_AVAILABLE`. |
| `POST /api/v1/trips/preview` | Public (`30/min/IP`; code `20/min/IP`) | Accepts `PreviewTripBodySchema` (exactly one of `inviteToken` or `shortCode`); returns `200` with `mode`, `title`, `expiresAt`, `serverTime` only. |
| `POST /api/v1/trips/join` | Public (`30/min/IP`; code `20/min/IP`) | Join room by `inviteToken` OR allowed `shortCode` (strictly rejected for `SAFE_TRIP`); enforces room capacity under `SELECT ... FOR UPDATE`, derives authoritative role from invite purpose, creates participant offline (`isOnline: false`) until socket connect, and returns `200` (`JoinTripResponseSchema`). |
| `GET /api/v1/trips/:id/state` | Participant JWT (same room) | Returns `200` authoritative `TripSnapshot` (`TripSnapshotSchema`: latest locations, active flares, active Guide pins, active safety alerts, live `viewerCount`, `version`). `shortCode` is non-null only for `CREATOR` on non-`SAFE_TRIP` rooms. |
| `POST /api/v1/trips/:id/end` | `CREATOR` (same room) | `EndTripBodySchema` (`{ "action": "COMPLETE" \| "KILL" }`). Returns `200` (`{ roomId, status, endedAt }`). Runs unified atomic `purgeRoom()`: marks room terminal, revokes invites, deletes `live_locations`, `road_flares`, `guide_waypoints`, `safety_alerts`, `push_subscriptions`, clears `route_geojson`, broadcasts `trip:ended`/`trip:killed`, and disconnects sockets. |
| `DELETE /api/v1/trips/:id/participants/:pid` | `CREATOR` or Self (same room; creator self-delete rejected) | Returns `200` (`RemoveParticipantResponseSchema`: `{ removedParticipantId, action, rotatedInvite }`). Deletes the member's `live_locations` and `push_subscriptions`, clears caches, and disconnects their sockets. Creator removal in `CONVOY`/`GUIDE_ME` rotates general invite + `shortCode` (`rotatedInvite`); self-leave (`LEFT`) and `SAFE_TRIP` removals return `rotatedInvite: null` without disturbing other guardians. |
| `GET /api/v1/trips/:id/invitations` | `CREATOR` (same room; `403` for `GUARDIAN`, `TRAVELER`, `VIEWER`, `GUIDE`, or cross-room) | Returns `200` (`ListInvitesResponseSchema`) listing redacted invite metadata (`id`, `roomId`, `purpose`, `label`, `status`, `useLimit`, `useCount`, timestamps, `joinedParticipants`). Never exposes `tokenDigest` or plaintext invite tokens. |
| `POST /api/v1/trips/:id/invitations` | `CREATOR` (same room) | `CreateInviteBodySchema` (`GENERAL_JOIN`, `GUIDE_JOIN`, or labeled `SAFE_TRIP_GUARDIAN`; optional `useLimit`; `rotate: true` in `CONVOY`/`GUIDE_ME`). Returns `201` (`CreateInviteResponseSchema`) with the one-time plaintext fragment `inviteUrl` (`/join#t=...`) and `shortCode` (`null` for `SAFE_TRIP` and `GUIDE_JOIN`). |
| `DELETE /api/v1/trips/:id/invitations/:inviteId` | `CREATOR` (same room; `403`/`404` on cross-room) | Isolated revocation (`200`, `RevokeInviteResponseSchema`: `{ inviteId, revokedAt, removedParticipantIds }`). Revokes only that specific invite digest and removes any participant who joined via `invite_id` (deleting their `live_locations` and `push_subscriptions` and disconnecting their sockets) **without disturbing other guardians or invites**. |
| `PUT /api/v1/trips/:id/route` | `CREATOR` on `SAFE_TRIP` only (`403` for `GUARDIAN`, cross-room, `CONVOY`, or `GUIDE_ME`) | `SetTripRouteBodySchema`: sets or clears the planned route corridor used by PostGIS `OFF_ROUTE` anomaly evaluation. Accepts an RFC 7946 GeoJSON `LineString` (`coordinates` of 2–500 finite `[lng, lat]` WGS84 vertices) or `null` to clear. Returns `200` (`SetTripRouteResponseSchema`: `{ roomId, vertexCount, updatedAt }`). Cleared automatically by `purgeRoom()`. |
| `POST /api/v1/trips/:id/alerts/:alertId/ack` | `GUARDIAN` or `CREATOR` (same room; `403` for other roles or cross-room) | `AcknowledgeSafetyAlertBodySchema` (`{ "action": "ACKNOWLEDGE" \| "DISMISS" }`, default `"ACKNOWLEDGE"`). Updates the advisory `safety_alerts` row, broadcasts updated `safety:alert`, and returns `200` (`AcknowledgeSafetyAlertResponseSchema`: `{ alert }`). |
| `POST /api/v1/trips/:id/push-subscriptions` | Authenticated participant (same room; cross-room `403`) | `RegisterPushSubscriptionBodySchema`: registers or upserts a push target (`channel: "WEB_PUSH"` with HTTPS `endpoint` + `keys: { p256dh, auth }`, OR `channel: "EXPO_PUSH"` with `expoPushToken`). Returns `201` (`RegisterPushSubscriptionResponseSchema`: `{ subscriptionId, channel, active: true }`). Endpoints, keys, and tokens are never logged. |
| `DELETE /api/v1/trips/:id/push-subscriptions` | Authenticated participant (same room; cross-room `403`) | `DeletePushSubscriptionBodySchema` (optional `subscriptionId`, `endpoint`, or `expoPushToken`; omit all fields to remove all of the caller's subscriptions in that room). Returns `200` (`DeletePushSubscriptionResponseSchema`: `{ deletedCount }`). |
| `POST /api/v1/trips/:id/location` | Authenticated sharing participant (`CREATOR`/`TRAVELER`, same room; `403` for `VIEWER`/`GUARDIAN`/`GUIDE` or cross-room) | Headless HTTP location ingest for background native senders (`apps/mobile-sender`). Validates `LocationUpdatePayloadSchema` (including optional `batteryPct`), enforces HTTP `roomAction` + per-participant sliding-window rate limits (`6/10s`), executes the same guarded PostGIS `live_locations` UPSERT under `FOR SHARE OF r, p` as Socket.IO, fans out `trip:location` to `room:<roomId>`, and triggers async `SAFE_TRIP` anomaly evaluation. Returns `200` (`HttpLocationUpdateResponseSchema`). |
| `DELETE /api/v1/trips/:id/location` | Authenticated sharing participant (same room; cross-room `403`) | Headless HTTP location stop. Deletes the caller's `live_locations` row under `FOR SHARE OF r, p`, clears in-memory anomaly tracking, and fans out `trip:location-cleared` over Socket.IO to `room:<roomId>`. Returns `200` (`HttpLocationStopResponseSchema`). |

#### Example: `POST /api/v1/trips`
Request:
```json
{
  "mode": "CONVOY",
  "title": "Faisalabad to Lahore Wedding Convoy",
  "creatorDisplayName": "Lead Civic",
  "vehicleType": "CAR",
  "ttlHours": 5,
  "destination": { "label": "Emporium Mall Lahore", "lat": 31.4673, "lng": 74.2659 }
}
```
Response (`201 Created` — `inviteUrl` and `shortCode` are `null` for `SAFE_TRIP`):
```json
{
  "roomId": "9a51f0a1-7e91-4b2f-a42e-0c50f194d902",
  "participantId": "1c2b93e2-20c1-4a28-9a51-20c11b021a77",
  "sessionToken": "eyJhbGci...",
  "shortCode": "K7M4P9",
  "inviteUrl": "https://dekhorasta.vercel.app/join#t=8a7f...192bit",
  "snapshot": { "...": "TripSnapshot" }
}
```

#### Example: `PUT /api/v1/trips/:id/route` (`SAFE_TRIP` `CREATOR` only)
Request (send `{ "routeGeojson": null }` to clear):
```json
{
  "routeGeojson": {
    "type": "LineString",
    "coordinates": [
      [74.3587, 31.5204],
      [74.3100, 31.5600]
    ]
  }
}
```
Response (`200 OK`):
```json
{
  "roomId": "9a51f0a1-7e91-4b2f-a42e-0c50f194d902",
  "vertexCount": 2,
  "updatedAt": "2027-01-01T00:00:00.000Z"
}
```

---

## 3. Socket.IO Real-Time Event Contract

### 3.1 Handshake, Presence & Isolation
Clients connect with `auth: { token: sessionToken, roomId }`. The Socket.IO middleware verifies the HS256 JWT (`aud: "rastalive:participant"`), confirms `trip_rooms.status IN ('CREATED', 'ACTIVE', 'ALERTED')` (unexpired) and `trip_participants.status === 'JOINED'`, joins `room:<roomId>` and `participant:<participantId>`, marks the participant online (`isOnline: true`), and immediately emits `trip:state`.

* Handshake rejects `REMOVED`/`LEFT` participants, mismatched rooms, and expired/ended rooms.
* Newly created/joined participants start with `isOnline: false` until a Socket.IO connection attaches; `resetPresence()` clears stale `is_online` flags on server boot, and the room sweeper releases never-connected non-creator seats after `never_connected_release_minutes` (10 min).
* Socket transport hardening: `maxHttpBufferSize: 10_000`, `connectionStateRecovery` disabled (ADR-022), CORS locked to `CORS_ORIGIN`.

### 3.2 Event Inventory

| Event | Direction | Delivery Class | Schema (`@rastalive/contracts`) | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `trip:join` | Client -> Server | Control *(10/10s limit)* | None (auth in handshake) | Requests immediate `trip:state` snapshot. |
| `trip:resync` | Client -> Server | Recovery *(10/10s limit)* | `TripResyncPayloadSchema` | Called on every reconnect; server emits a fresh `trip:state` snapshot directly to that socket (contains latest locations + all active durable flares/pins/alerts; never replays stale GPS). |
| `location:update` | Client -> Server | **Latest-Value** | `LocationUpdatePayloadSchema` | Validated, rate-limited (`6/10s`), accuracy-gated, UPSERTed under `FOR SHARE OF r, p`, broadcast via `trip:location`, and evaluated asynchronously for `SAFE_TRIP` anomalies. |
| `trip:location` | Server -> Room | **Latest-Value** | `TripLocationEventSchema` | Broadcasts server-validated latest position (`receivedAt` attached by server). |
| `participant:status` | Server -> Room | Presence | `ParticipantStatusEventSchema` | Join/leave/remove and online/offline; includes `role`, `vehicleType`, `membership`, `lastSeenAt`, `viewerCount` (connected `VIEWER` + `GUARDIAN`). The UI lists **everyone** who can see you. |
| `roadflare:create` | Client -> Server | **Durable (Ack)** | `RoadFlareCreatePayloadSchema` | Rate-limited (`6/min`); persisted BEFORE ack callback (`{ ok, flareId }`); idempotent by UUID. |
| `roadflare:created` | Server -> Room | **Durable** | `RoadFlareCreatedEventSchema` | Broadcasts persisted flare with stable UUID and policy TTL (`15m` default, `60m` `EMERGENCY`). |
| `location:stop` | Client -> Server | Control | None | Deletes the caller's latest location under `FOR SHARE OF r, p`; server emits `trip:location-cleared`. Sharing resumes with the next `location:update`. |
| `trip:location-cleared` | Server -> Room | Control | `LocationClearedEventSchema` | Remove that participant's marker. |
| `roadflare:resolve` | Client -> Server | **Durable** *(10/10s limit)* | `RoadFlareResolvePayloadSchema` | Sender or creator only. |
| `roadflare:resolved` | Server -> Room | **Durable** | `RoadFlareResolvedEventSchema` | Remove the flare banner and pin. |
| `guidepin:create` | Client -> Server | **Durable (Ack)** | `GuidePinCreatePayloadSchema` | `GUIDE`, or `CREATOR` in `GUIDE_ME`; rate-limited (`10/min`); enforces max 3 active pins (`<= 40` chars, 30-min TTL); persists before ack. |
| `guidepin:expire` | Client -> Server | **Durable** *(10/10s limit)* | `GuidePinExpirePayloadSchema` | Guide or `GUIDE_ME` creator only. |
| `guidepin:created` / `guidepin:expired` | Server -> Room | **Durable** | `GuidePinCreatedEventSchema` / `GuidePinExpiredEventSchema` | Broadcasts temporary directional pin lifecycle. |
| `roadflare:receipt` *(post-launch, P1.2)* | Client -> Server | **Durable** | `RoadFlareReceiptPayloadSchema` | Records `DELIVERED` / `ACKNOWLEDGED` in `event_receipts`; emits `roadflare:status`. |
| `safety:alert` | Server -> Room | **Durable (P2)** | `SafetyAlertEventSchema` | Advisory guardian anomaly alert (`OFF_ROUTE`, `UNPLANNED_STOP`, `LOW_BATTERY`, `SIGNAL_LOST`, `MANUAL_EMERGENCY`); triggers async Web Push / Expo Push for `OPEN` alerts. |
| `trip:ended` / `trip:killed` | Server -> Room | **Terminal** | `TripTerminalEventSchema` | Clients clear local state immediately; server disconnects sockets on Kill/Complete/Expire. |
| `trip:error` | Server -> Client | Error | `TripErrorPayloadSchema` | Validation, capacity, rate-limit, or permission error. |

### 3.3 Cross-Cutting Rules
* **Control-event rate limiter:** Each socket shares a sliding-window limiter of **10 events per 10 seconds** across `trip:join`, `trip:resync`, `roadflare:resolve`, and `guidepin:expire`; excess calls receive `trip:error` (`code: "RATE_LIMITED"`).
* Any `flareId` / `pinId` / `participantId` / `inviteId` / `alertId` in a request must belong to the token's room, else `403 FORBIDDEN`.
* `snapshot.shortCode` is non-null only for the `CREATOR` of a `CONVOY` or `GUIDE_ME` room.
* Room capacity or viewer cap reached: `409 ROOM_CAPACITY_REACHED`; active-room cap reached: `429 RATE_LIMITED`.
* `location:update` is sent via `socket.volatile.emit`; the server never enables Socket.IO connection state recovery.

### 3.4 Road Flare Lifecycle States
`LOCAL_PENDING` (client offline/sending) -> `ACCEPTED` (persisted in Postgres + server ack received) -> `BROADCAST` (emitted to connected sockets) -> `RESOLVED` / `EXPIRED`. Post-launch (P1.2) receipts add `DELIVERED` and `ACKNOWLEDGED`.
