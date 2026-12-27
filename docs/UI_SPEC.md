# UI & UX Specification — RastaLive

**Document Version:** 1.3 | **Date:** 2026-12-22  
**Design Philosophy:** High-contrast, sunlight-readable dashboard ergonomics with large thumb targets (`>= 52px`), zero chat clutter, and unambiguous visual states (never relying on color alone — always pair color with icon + text badge).

---

## Global UX Rules (Every Screen)
1. **Honest Freshness & Connection Pill:** Always display explicit participant state: `LIVE` (<15s, emerald), `WEAK SIGNAL` (15–60s, amber), `STALE` (>60s + exact `lastSeenAt`, red), `RECONNECTING`, `DISCONNECTED`, or `ENDED`. Separately, `GPS NOT UPDATING` (grey marker + position age) when the fix is older than 60s.
2. **Foreground Disclosure (Phase 1 Web Sender):** Display a calm, dismissible info chip while actively sending from a mobile browser: *"Keep screen open to share live location (browser pauses when locked)."*
3. **Permission Recovery:** If `GeolocationPositionError.PERMISSION_DENIED` occurs, show a 3-step visual guide for Android Chrome and iOS Safari instead of a dead toast.
4. **Zero Marketing Claims:** Never display unverified latency, battery, or coverage promises in UI copy.

---

## Screen 1: Landing, Create Room & Simulator (`/`)
* **Primary Actions:**
  1. **Start a Trip Room** — choose mode (`Convoy` or `Guide Me`; `Safe Trip` is shown disabled as "Coming with the mobile app"), enter title + your display name + optional destination (tap the map) + TTL (`1–24h`, default `4h`).
  2. **Join with 6-Char Code** (Guide Me shows as "Coming soon" until release 0.2) — large 6-box uppercase input (strictly for `CONVOY` / `GUIDE_ME`).
  3. **Try 3-Car Motorway Demo (`DEMO`, after launch)** — launches an interactive simulated M-2 convoy so first-time visitors or reviewers can inspect live marker glide, direct distance gaps, Guide pins, and Road Flares in 5 seconds.

---

## Screen 2: Zero-Install Join Screen (`/join`)
* Displays room title, mode badge, and expiry countdown.
* Minimal 2-field form: **Display Name** (`1–40` chars) + **Vehicle Type** (`Car`, `Bike`, `Van`, `Bus`, `Rickshaw`, `Walking`) + **Role Toggle** (`Share My Location` vs. `View Only`; hidden for Guide and Guardian links).
* Zero account creation, zero phone/email/CNIC prompts.
* One-line consent under the button: who will see you, for how long, link to `/privacy`.

---

## Screen 3: Live Trip Map Workspace (`/trip/[roomId]`)
* **Full-Bleed Interactive MapLibre Canvas (`100dvh`):**
  * Smoothly gliding vehicle markers with display name chips, directional chevron (only when `speed >= 1.5 m/s`), and freshness dot.
  * Optional cached destination route polyline + destination pin with **1-tap Open in Google Maps**.
  * Active Road Flare map badges (15-min countdown) and numbered Guide-Me pins (`1`, `2`, `3`).
* **Top Compact Bar:**
  * Room title + Share QR/Link button.
  * **Viewer Transparency Pill:** e.g., `"👁 2 watching"` — tapping opens the live viewer list (and individual revoke buttons for creator/Safe-Trip traveler).
  * Red **Kill Room** button (creator only; others see **Leave**) (2-step slide/confirm modal explaining immediate link revocation and coordinate purge).
* **Bottom Mode-Adaptive Tray:**
  * **`CONVOY` Mode:** Scrollable participant strip showing each car's **Direct Distance** from you + freshness age, plus 1-tap **Road Flare Bar** (`Chai`, `Fuel`, `Puncture`, `Traffic`, `Wait Up`, `Reached`, `Emergency`) with sender status (`Sending…` → `Sent` / `Failed · Retry`). `Emergency` is press-and-hold. Sender or creator can mark a flare resolved. (`Seen by N` is after launch.)
  * **`GUIDE_ME` Mode:** Prominent **"Drop Turn Pin"** toggle -> Guide taps map -> selects quick preset (*"Turn left"*, *"Right here"*, *"Park here"*) or types `<= 40` char label -> travelers immediately see pin banner + **Open in Google Maps**.
  * **`SAFE_TRIP` Mode (Phase 2 only):** Route status card, battery % (when reported by native OS), advisory anomaly cards (*"Possible stop — check in"*), and collapsible **Emergency Helper Sheet** (`Call Police 15`, `Call Rescue 1122`, `Call Motorway 130`, `Copy Exact GPS`, with explicit non-dispatch notice).
* **Sharing control:** a large **Stop sharing / Share my location** toggle that always shows the current state.
* **Incoming flare:** full-width banner with sender and type, plus sound/vibration where supported.
* **Map-switch warning:** before opening Google Maps, confirm that location sharing pauses while the user is in another app.
* **Other states:** see `CLIENT_SPEC.md` §7.
