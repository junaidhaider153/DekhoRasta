# API & Real-Time Event Contract — RastaLive

**Document Version:** 1.3 | **Date:** 2026-12-22  
**Shared Runtime Schemas:** `packages/contracts/src/schemas.ts`, `packages/contracts/src/events.ts`  
**Base URL:** `/api/v1` (Express 5) | **Realtime Transport:** Socket.IO 4.8.4 (authenticated handshake)

---

## 1. Global Conventions, Auth & Error Envelope

* **Authentication:** Every room action uses a short-lived signed JWT (`Authorization: Bearer <sessionToken>`, `aud: "rastalive:participant"`) containing `{ sub: participantId, roomId, role }`. Server NEVER trusts client-supplied `participantId`, `roomId`, or `role`.
* **Idempotency:** Durable mutating events (`roadflare:create`, `guidepin:create`) MUST include a client-generated UUID `idempotencyKey`.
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
Codes: `VALIDATION_ERROR` (400), `UNAUTHORIZED` (401), `FORBIDDEN` (403), `TRIP_NOT_FOUND` (404), `TRIP_ENDED` (410), `SHORT_CODE_FORBIDDEN` (400/403), `MODE_NOT_AVAILABLE` (403), `INVITE_INVALID` (401), `PARTICIPANT_REMOVED` (403), `ROOM_CAPACITY_REACHED` (409), `PIN_LIMIT_REACHED` (409), `RATE_LIMITED` (429), `ROUTING_UNAVAILABLE` (503).

---

## 2. REST API Endpoint Reference (`/api/v1`)

| Method & Route | Authorization | Purpose |
| :--- | :--- | :--- |
| `GET /health/live` *(no `/api/v1` prefix)* | Public / Internal | Process liveness probe. |
| `GET /health/ready` | Public / Internal | PostgreSQL + PostGIS connectivity readiness probe. |
| `POST /api/v1/trips` | Public (rate-limited `10/min/IP`) | Create trip room (`CONVOY`, `GUIDE_ME`, or `SAFE_TRIP`); returns `roomId`, `participantId`, `sessionToken`, `inviteUrl` (192-bit), `shortCode` (`null` for `SAFE_TRIP`), and initial `TripSnapshot`. A mode not in `enabled_modes` returns `403 MODE_NOT_AVAILABLE`. |
| `POST /api/v1/trips/preview` | Public (rate-limited, shares join limits) | Exactly one of `inviteToken` or `shortCode`; returns `mode`, `title`, `expiresAt`, `serverTime` only. |
| `POST /api/v1/trips/join` | Public (rate-limited `30/min/IP`; code lookup `20/min/IP`) | Join room by `inviteToken` OR allowed `shortCode` (strictly rejected for `SAFE_TRIP`); validates capacity & expiry; returns `participantId`, `sessionToken`, and `TripSnapshot`. |
| `GET /api/v1/trips/:id/state` | Participant JWT (same room) | Authoritative `TripSnapshot` (latest locations, active flares, active Guide pins, viewer count, `version`). Used on initial render & reconnect. |
| `POST /api/v1/trips/:id/invitations` | Creator / Safe-Trip Traveler | Create or rotate (`rotate: true`) scoped invitation (`GENERAL_JOIN`, `GUIDE_JOIN`, or individual `SAFE_TRIP_GUARDIAN` link with optional label e.g. `"Abbu"`). |
| `DELETE /api/v1/trips/:id/invitations/:inviteId` | Creator / Safe-Trip Traveler | Individually revoke one invitation digest AND mark any participants who joined via `invite_id` as `REMOVED`, deleting their locations and disconnecting their sockets. |
| `DELETE /api/v1/trips/:id/participants/:pid` | Creator / Safe-Trip Traveler / Self | Creator removes a member (rotates code + general invite and returns `RemoveParticipantResponseSchema` with `rotatedInvite`); any participant may delete **themselves** (`rotatedInvite: null`). Disconnects their sockets (`403` if targeting another room). |
| `POST /api/v1/trips/:id/end` | Creator / Safe-Trip Traveler | `{ "action": "COMPLETE" | "KILL" }`. `KILL` executes atomic revocation, socket disconnect, active coordinate/flare/pin purge, and broadcasts `trip:killed`. |
| `GET /api/v1/trips/:id/route` | Participant JWT (same room) | Optional cached route polyline proxy (OSRM/Valhalla when enabled; gracefully returns `204` or direct-distance metadata when routing is disabled/unavailable). |

#### Example: `POST /api/v1/trips`
Request:
```json
{
  "mode": "CONVOY",
  "title": "Faisalabad to Lahore Wedding Convoy",
  "creatorDisplayName": "Junaid (Lead Civic)",
  "vehicleType": "CAR",
  "ttlHours": 5,
  "destination": { "label": "Emporium Mall Lahore", "lat": 31.4673, "lng": 74.2659 }
}
```
Response (`201 Created`):
```json
{
  "roomId": "9a51f0a1-7e91-4b2f-a42e-0c50f194d902",
  "participantId": "1c2b93e2-20c1-4a28-9a51-20c11b021a77",
  "sessionToken": "eyJhbGci...",
  "shortCode": "K7M4P9",
  "inviteUrl": "https://rastalive.app/join#t=8a7f...192bit",
  "snapshot": { "...": "TripSnapshot" }
}
```

---

## 3. Socket.IO Real-Time Event Contract

### 3.1 Handshake & Isolation
Clients connect with `auth: { token: sessionToken, roomId }`. The Socket.IO middleware verifies the JWT, confirms `trip_rooms.status IN ('CREATED', 'ACTIVE', 'ALERTED')` and `trip_participants.status === 'JOINED'`, joins `room:<roomId>`, and immediately emits `trip:state`.

Handshake also rejects `REMOVED`/`LEFT` participants and expired rooms. Each socket joins `room:<roomId>` and `participant:<participantId>`.

### 3.2 Event Inventory

| Event | Direction | Delivery Class | Schema (`@rastalive/contracts`) | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `trip:join` | Client -> Server | Control | None (auth in handshake) | Requests immediate `trip:state` snapshot. |
| `trip:resync` | Client -> Server | Recovery | `TripResyncPayloadSchema` | Called on every reconnect; server responds by emitting a fresh `trip:state` snapshot directly to that socket (contains latest locations + all active durable flares/pins/alerts; never replays stale GPS). |
| `location:update` | Client -> Server | **Latest-Value** | `LocationUpdatePayloadSchema` | Validated, rate-limited, accuracy-gated, broadcast via `trip:location`, checkpointed to Postgres. |
| `trip:location` | Server -> Room | **Latest-Value** | `TripLocationEventSchema` | Broadcasts server-validated latest position (`receivedAt` attached by server). |
| `participant:status` | Server -> Room | Presence | `ParticipantStatusEventSchema` | Join/leave/remove and online/offline; includes `role`, `vehicleType`, `membership`, `lastSeenAt`, `viewerCount` (connected `VIEWER` + `GUARDIAN`). The UI lists **everyone** who can see you. |
| `roadflare:create` | Client -> Server | **Durable (Ack)** | `RoadFlareCreatePayloadSchema` | Persisted BEFORE ack callback (`{ ok, flareId }`); idempotent by UUID. |
| `roadflare:created` | Server -> Room | **Durable** | `RoadFlareCreatedEventSchema` | Broadcasts persisted flare with stable UUID and 15-min expiry. |
| `location:stop` | Client -> Server | Control | None | Deletes the caller's latest location; server emits `trip:location-cleared`. Sharing resumes with the next `location:update`. |
| `trip:location-cleared` | Server -> Room | Control | `LocationClearedEventSchema` | Remove that participant's marker. |
| `roadflare:resolve` | Client -> Server | **Durable** | `RoadFlareResolvePayloadSchema` | Sender or creator only. |
| `roadflare:resolved` | Server -> Room | **Durable** | `RoadFlareResolvedEventSchema` | Remove the flare banner and pin. |
| `guidepin:expire` | Client -> Server | **Durable** | `GuidePinExpirePayloadSchema` | Guide or `GUIDE_ME` creator only. |
| `roadflare:receipt` *(after launch, P1.2)* | Client -> Server | **Durable** | `RoadFlareReceiptPayloadSchema` | Records `DELIVERED` / `ACKNOWLEDGED` in `event_receipts`; emits `roadflare:status`. |
| `guidepin:create` | Client -> Server | **Durable (Ack)** | `GuidePinCreatePayloadSchema` | `GUIDE`, or `CREATOR` in `GUIDE_ME`; enforces max 3 active pins (`<= 40` chars); persists before ack. |
| `guidepin:created` / `guidepin:expired` | Server -> Room | **Durable** | `GuidePinCreatedEventSchema` / `GuidePinExpiredEventSchema` | Broadcasts temporary directional pin lifecycle. |
| `safety:alert` | Server -> Room | **Durable (P2)** | `SafetyAlertEventSchema` | Advisory guardian anomaly alert (`OFF_ROUTE`, `UNPLANNED_STOP`, `LOW_BATTERY`, `SIGNAL_LOST`). |
| `trip:ended` / `trip:killed` | Server -> Room | **Terminal** | `TripTerminalEventSchema` | Clients clear local state immediately; server disconnects sockets on Kill. |
| `trip:error` | Server -> Client | Error | `TripErrorPayloadSchema` | Validation, capacity, rate-limit, or permission error. |

### 3.3 Cross-Cutting Rules
* Any `flareId` / `pinId` / `participantId` in a request must belong to the token's room, else `FORBIDDEN`.
* `snapshot.shortCode` is non-null only for the creator.
* Room capacity, viewer cap or active-room cap reached: `409 ROOM_CAPACITY_REACHED` (`429 RATE_LIMITED` for the active-room cap).
* `location:update` is sent volatile; the server never enables Socket.IO connection state recovery.

### 3.4 Road Flare Lifecycle States
`LOCAL_PENDING` (client offline/sending) -> `ACCEPTED` (persisted in Postgres + server ack received) -> `BROADCAST` (emitted to connected sockets) -> `RESOLVED` / `EXPIRED`. After launch (P1.2) receipts add `DELIVERED` and `ACKNOWLEDGED`.
