# Web Client Specification (Session, GPS, Map, PWA) — RastaLive

**Document Version:** 1.4 | **Date:** 2026-12-22 | **Applies to:** `apps/web`

---

## 1. Routes

| Route | Purpose |
| :--- | :--- |
| `/` | Create a trip, enter a 6-char code |
| `/join#t=<token>` or `/join#c=<CODE>` | Preview, then join. The fragment is never sent to a server |
| `/trip/[roomId]` | Live map |
| `/privacy` | What is collected, when it is deleted, backup caveat |
| `/poc/map` | Phase 0 only; remove before launch |

On `/join`, read the fragment (`#t=` or `#c=`) once, then clear it with `history.replaceState`. Entering a 6-char code on `/` navigates to `/join#c=<CODE>`. Reject/strip any token accidentally placed in `?t=` query params and never log tokens in analytics or error reports. Set `Referrer-Policy: no-referrer`.

**Keeping the invite until joined:** hold the token in memory and `sessionStorage` (`rl:pending-invite`) until the join succeeds, then delete it. This keeps reloads working and lets "Copy link" rebuild the full `/join#t=…` URL even though the address bar was cleared.

## 2. Session Persistence

Store one record per room in `localStorage` under `rl:room:<roomId>`:
`{ participantId, sessionToken, role, inviteUrl?, shortCode?, lastSequence, expiresAt }`

- On load of `/trip/[roomId]`, reuse the session. Never join twice.
- The server cannot recover a raw invite token, so the creator's `inviteUrl` lives only here. Update `inviteUrl` and `shortCode` in `rl:room:<roomId>` immediately whenever `POST /invitations` (`rotate: true`) or `DELETE /participants/:pid` returns a non-null `rotatedInvite`. If lost, rotate the invite.
- Delete the record on end, kill, leave, removal, expiry, or a `401`/`404`/`410` response.
- `/trip/[roomId]` with no saved session (someone shared the address bar): show "Ask the organiser for an invite link" and a code box. Do not call the state API.

## 3. GPS Pipeline (`lib/geoTracker.ts`)

1. Start only after a user tap ("Share my location"), with `enableHighAccuracy: true`.
2. Keep the latest raw fix from `watchPosition`. A **timer** decides when to send (3s moving, 5s slow, 10s stationary), because many phones stop firing callbacks when still.
3. Stationary sends repeat the last fix with `heartbeatOnly: true`.
4. Accuracy: no accepted fix yet → accept up to 500m and badge "approximate". After that, above 80m send a heartbeat of the last good fix. If fixes stay above 500m, show "Turn on Precise Location" with steps for Android and iOS (FR-24).
4a. `capturedAt` is always the time of the fix being sent, never "now". A heartbeat keeps the old value.
4b. If `watchPosition` is silent for 20s (`refresh_fix_after_ms`), call `getCurrentPosition({ enableHighAccuracy: true, maximumAge: 0, timeout: 10000 })` so a parked car with working GPS stays current.
5. If `speed` is null, derive it from displacement and time.
6. `sequence = max(storedLast, snapshotLast) + 1`, persisted after each send.
7. `serverOffset = serverTime - Date.now()` from every snapshot. Send `capturedAt` corrected by it, and compute freshness with it.
8. Send with `socket.volatile.emit("location:update", …)`. A plain `emit` is buffered while disconnected and replayed on reconnect, which breaks the never-replay rule.
9. `clearWatch()` on unmount, end, kill, leave and **Stop sharing** (which also emits `location:stop` and releases the wake lock).

**Flares (durable):** `socket.timeout(5000).emitWithAck("roadflare:create", …)`. On timeout retry with the **same** `idempotencyKey`; after 3 tries show `Failed · Retry`.

**Server side:** `heartbeatOnly` updates `receivedAt` without moving the marker or changing `capturedAt`. A rejected-for-accuracy fix must still count as a sign of life.

## 4. Backgrounding (Honest Behaviour)

- Show "Keep this screen open to share your location" while sending.
- Before opening Google Maps, confirm: "Your location pauses while you are in another app."
- On `visibilitychange` to visible: re-acquire the wake lock, reconnect, send `trip:resync`, send one fresh fix.
- Others see the age of the last fix grow; never animate a stale marker.
- **Alerts:** create/resume one `AudioContext` inside the Share or Join tap so later flare sounds are allowed. `navigator.vibrate` is feature-detected (not available on iOS Safari). Always show the visual banner too.
- Detect in-app browsers (Instagram, Facebook and similar webviews). If geolocation fails there, show "Open in Chrome/Safari" with a copy-link button.

## 5. Map (`components/LiveTripMap.tsx`)

`maplibre-gl` 6 used directly (no wrapper), client component only. This recipe was build- and render-tested on Next.js 16.5.3:

```ts
"use client";
import { Map, setWorkerUrl, GPUInitializationError } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";

// inside useEffect
setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url).toString());
try {
  map = new Map({ container, style: process.env.NEXT_PUBLIC_MAP_STYLE_URL! });
} catch (e) {
  if (e instanceof GPUInitializationError) showListFallback(); // no WebGL2
  else throw e;
}
return () => map?.remove();
```

- One map instance; one `Marker` per participant, updated imperatively.
- Keep the OpenFreeMap / OpenStreetMap attribution visible.
- `next.config.ts` needs `transpilePackages: ["@rastalive/contracts"]`.
- **Turbopack worker fallback:** If `next dev` hits hashed worker chunk resolution issues (`vercel/next.js#99674`), copy `node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs` to `apps/web/public/maplibre-gl-worker.mjs` in a `postinstall` script and call `setWorkerUrl("/maplibre-gl-worker.mjs")`.
- No WebGL2: show a participant list with direct distance and freshness. This replaces the Leaflet fallback as the first option.

## 6. PWA Scope (MVP)

- `app/manifest.ts`: name, icons (192, 512, maskable), `display: "standalone"`, theme colour. Set `viewport-fit=cover` and respect safe areas.
- **No caching service worker.** Stale HTML or API data is a safety problem here, and a service worker cannot read location.
- Do not push installation. Invite links open in the browser, which may not share storage with an installed app.
- Web Push is Phase 2; on iOS it works only for Home Screen web apps.

## 6a. Security Headers (`next.config.ts`, all routes)

`Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: frame-ancestors 'none'`, `Permissions-Policy: geolocation=(self)`. A fuller script policy can follow after launch.

**PoC only:** `/poc/map` reads the key from `#k=` and sends it in the socket `auth`. Never expose it as `NEXT_PUBLIC_*`.

---

## 7. UI States Every Screen Must Handle

Permission prompt, permission denied (with recovery steps), no GPS yet, offline, reconnecting, room full, room ended/killed, removed by organiser, invite invalid, precise location off, GPS not updating, sharing stopped.
