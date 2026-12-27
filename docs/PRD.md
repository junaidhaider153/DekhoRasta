# Product Requirements Document (PRD) — RastaLive

**Product Name:** RastaLive — Ephemeral Multi-User Live Convoy, Co-Pilot Guiding & Trip-Safety Platform  
**Document Version:** 1.3 | **Date:** 2026-12-22 | **Status:** Pre-development baseline (development-ready)  
**Product Promise:** *One temporary trip room for every journey that matters.* Friends, families, and travel groups share a live map via link or QR code—seeing live vehicle positions, direct/route gaps, 1-tap Road Flares, and temporary Guide-Me pins—without default 24/7 surveillance or permanent GPS history.  
**Companion Docs:** `docs/TRD.md`, `docs/TDD.md`, `docs/SRS.md`, `docs/ROADMAP.md`, `docs/MVP_FAST_TRACK.md`, `docs/DEVELOPMENT_PLAN.md`, `docs/AI_AGENT_ARCHITECTURE.md`, `docs/UI_SPEC.md`

---

## 1. Executive Summary & Vision

During intercity motorway drives (e.g., M-2, M-3, M-4), wedding convoys, university tours, group meetups, and solo commutes across Pakistan and South Asia, groups routinely cobble together messaging-app live pins, phone calls, and manual text messages. Existing tools leave three sharp everyday gaps:
1. **Multi-Vehicle Convoy & Group Coordination:** Messaging live pins get buried in chat spam, lack a shared destination or vehicle gap metrics, and offer no structured one-tap road signals when one car stops for fuel, chai, or a puncture.
2. **Co-Pilot Street Guiding (`GUIDE_ME`):** In unmarked housing societies and dense bazaars where map pins land in the wrong street, hosts spend 15 minutes shouting verbal directions over a phone call instead of dropping live visual turn markers onto the approaching friend's map.
3. **Trip-Scoped Guardian Visibility (`SAFE_TRIP`):** Permanent family-tracking apps enforce 24/7 surveillance that feels intrusive for temporary trips, whereas passive chat pins offer no route corridor, no viewer transparency, and no advisory anomaly check-ins.

**RastaLive** unifies all three workflows inside **one Ephemeral Trip-Room Engine** with three modes (`CONVOY`, `GUIDE_ME`, `SAFE_TRIP`). Participants join from a link or QR code with zero permanent account; rooms auto-expire on arrival or TTL; active coordinates use rolling latest-location-only storage.

---

## 2. Target Users, Roles & Trust Boundaries

| Role | Primary Goals | Permissions by Mode | Trust Boundary |
| :--- | :--- | :--- | :--- |
| **Creator / Organizer** | Start a trip room, distribute invite link/QR, keep group clean | Create room, rotate/revoke invites, appoint Guide, remove members, End / Kill Room | Authenticated temporary session (`role: CREATOR`) |
| **Traveler / Sender** | Share live movement effortlessly without distractions | Transmit own GPS, view authorized room members, send Road Flares, leave (and Kill Room in `SAFE_TRIP`) | Untrusted client; identity/room derived strictly from server JWT |
| **Guide** *(Guide-Me)* | Visually steer approaching friends to the exact door/gate | View travelers, drop/expire up to 3 temporary directional pins (`<= 40` chars), never impersonate travelers | Role-scoped session (`role: GUIDE`) |
| **Viewer / Guardian** | Follow trip progress smoothly from any mobile browser | Read-only live map + alerts; individually revocable in `SAFE_TRIP` | Zero-install browser viewer (`role: VIEWER` or `GUARDIAN`) |

---

## 3. Product Modes & Honest Platform Strategy

| Mode | Primary Use Case | Participants | Core Map & Controls | Release Gate |
| :--- | :--- | :--- | :--- | :---: |
| **`CONVOY`** | Family motorway cars, friends heading to a venue, biker/tour groups | 2–15 active senders initially | Shared map, optional route polyline, direct/route vehicle gaps, 1-tap Road Flares (`CHAI`, `FUEL`, `PUNCTURE`, `TRAFFIC`, `WAIT_UP`, `REACHED`, `EMERGENCY`) | **Phase 1 Web** |
| **`GUIDE_ME`** | Guiding a friend through unfamiliar streets or unmarked housing colonies | 1–5 travelers + 1 Guide | Live traveler marker, temporary Guide-Me pins with short labels (`<= 40` chars), 1-tap Google Maps deep-link | **Phase 1 Web** |
| **`SAFE_TRIP`** | Solo traveler sharing a planned commute/bus ride with trusted family | 1 traveler + 1–5 individually invited guardians | **192-bit private links only (no 6-char codes)**, viewer list, Kill Room, advisory off-route/stop alerts, optional native battery telemetry, 15/1122/130 helper shortcuts | **Phase 2 Native Sender** *(not creatable before then)* |

> **Honest Safety Boundary (ADR-001):** Mobile browsers suspend `watchPosition()` when a phone locks or switches apps, and release Screen Wake Lock when hidden. Phase 1 Web is explicitly positioned as a **foreground tracking experience** (car mount / active screen). Locked-screen `SAFE_TRIP` tracking and family-safety marketing are strictly gated behind the **Phase 2 Expo Native Companion Sender**.

---

## 4. Strict MVP Scope vs. Explicit Exclusions

### 4.1 Phase 1 Web MVP (In Scope)
* Zero-login ephemeral room creation (`CONVOY` & `GUIDE_ME`) with configurable TTL (default 4h, max 24h), QR code, 192-bit invite URL, and 6-char short lookup code.
* Join preview, saved session across reloads, and removal that actually keeps a removed person out.
* Multi-user live map on **MapLibre GL JS v6.23** + configurable OpenFreeMap vector tiles with smooth `requestAnimationFrame` marker glide and heading arrows (suppressed at `< 1.5 m/s`).
* Honest freshness badges (`LIVE <15s`, `WEAK_SIGNAL 15-60s`, `STALE >60s` with exact `lastSeenAt`).
* Pairwise direct Haversine distance (clearly labeled `"Direct distance"`) + optional cached route polyline when destination is set.
* Durable 1-Tap Road Flares with stable IDs, persistence, sender states (`Sending` → `Sent` / `Failed`), and reconnect recovery. Incoming flares alert with sound/vibration where the browser allows. (Delivery/acknowledgement receipts: after launch.)
* Interactive Guide-Me temporary pins (max 3 active per room, `<= 40` chars) + 1-tap `"Open in Google Maps"` deep-link.
* **Stop / resume sharing** without leaving the room.
* Position age shown separately from connection state, so a connected phone with a frozen GPS never looks live.
* Plain-language privacy and terms page, with consent before the first location share (`PRIVACY_AND_TERMS_DRAFT.md`).
* Viewer transparency badge (server-verified live viewer count) + 1-tap **Kill Room** immediate revocation & active-store purge.
* *After launch:* **3-Car Simulated Motorway Convoy** (visibly labeled `DEMO`) so evaluators can test sync and flares solo.

> **Known limit:** sharing pauses when a user switches to another app, including Google Maps. The launch target is a mounted phone or a passenger's phone; this is validated at Gate G0 (`DEVELOPMENT_PLAN.md`, T0.6).

### 4.2 Explicitly Excluded From MVP (Anti-Bloat Guard — ADR-003)
* General text chat rooms and multi-photo chat feeds.
* Always-on group voice calls (optional Push-to-Talk bursts deferred to Phase 3 reusing proven MicRelay WebRTC components).
* Custom turn-by-turn voice navigation engine or competing with Google Maps local POI search.
* Permanent GPS history timelines, 24/7 family surveillance circles, user accounts/social feeds, or carpool marketplace matching.
* Runtime AI agents (strictly Phase 4 opt-in per `configs/agent.yaml`).

---

## 5. Core User Journeys

### Journey A: Motorway Convoy (`CONVOY`, Phase 1 Web)
1. Lead car driver opens RastaLive, enters `"Lahore Family Convoy"`, taps the map to set the destination, taps **Create Convoy** -> displays QR + 6-char code + WhatsApp share link.
2. Three family cars tap the link in mobile Chrome/Safari, enter display name (`"Uncle Tariq — Civic"`), allow browser location, mount phone on dashboard (Screen Wake Lock engaged).
3. All four cars glide smoothly on one map showing each car's direct distance from you (`2.4 km away · direct`; "ahead/behind" needs a route and is not claimed). Car 3 taps **`FUEL`** flare -> persisted on server, alerts every car with a banner, sound and map pin until dismissed or resolved.
4. On arrival, creator taps **End / Kill Room** -> coordinates purged immediately, links revoked.

### Journey B: Directing a Friend (`GUIDE_ME`, Phase 1 Web)
1. Host opens RastaLive in `GUIDE_ME` mode and sends the link to a lost friend.
2. Friend taps link, shares foreground location, and starts moving.
3. Host watches the friend approach a tricky housing society roundabout, taps the exact corner on the map, and drops a pin: `"Turn left at green bakery"` (max 40 chars).
4. Pin animates onto the friend's map with a 1-tap **Open in Google Maps** button; once passed, Host expires the pin.

### Journey C: Solo Commute Safety (`SAFE_TRIP`, Phase 2 Native Sender)
1. Traveler opens the lightweight RastaLive Native Sender app (Expo), enters destination, and generates two individual private guardian links (`Abbu`, `Hamza` — zero short codes).
2. Guardians open their links in regular mobile Chrome/Safari with zero app install; traveler sees `"2 watching: Abbu, Hamza"` live.
3. Traveler locks phone in bag; Android Foreground Service / iOS Always mode keeps streaming adaptive GPS. If route deviates `> 500m` for `> 45s` or stops `> 5 min`, guardians receive an **advisory check-in alert** (never falsely claiming confirmed emergency). One tap on **Kill Link** revokes all guardian access immediately.

---

## 6. Market Context & Provisional Success Gates

* **Market Context (Secondary Benchmarks, Dec 2026):** Global personal safety app reports estimate $1.11B–$2.03B (2026), and Life360 reported 107.7M global MAU, 3.4M Paying Circles, and $174.1M Q3 2026 revenue (9 Nov 2026). These prove category scale globally but do NOT constitute a validated Pakistan TAM or consumer willingness-to-pay forecast.
* **Commercial Hypothesis (Phase 3 Validation):** B2B2C branded trip rooms for northern Pakistan tour operators, university/corporate pick-and-drop vans, and wedding/event shuttles—to be validated via 5–10 structured interviews before defining paid pricing tiers.
* **Existing Alternatives (searched 22 Dec 2026, listings not tested):** the core idea is **not new**. Packbound and Shared Routes advertise no-account, link-join live group maps; Vamio, Convoy Tracker, Konvoyage and others offer native convoy apps; messaging apps and Google Maps offer live-location sharing. Do not market RastaLive as the first of its kind.
* **Differentiation to test (hypotheses, not proven):** `GUIDE_ME` turn pins; honest connection vs. position freshness; Pakistan context (flare types, Roman Urdu labels later, motorway helplines); no history by design. T0.0 includes a 30-minute trial of two alternatives to confirm there is still a reason to build.
* **Launch Success Measures (provisional):** 10 real trips by people other than you within 30 days of launch; at least 3 groups use it twice; no privacy incident. Counted from anonymous server log events only.
* **Provisional Release Gates (Measure Before Claiming):**
  * Phase 0: 2 physical phones on cellular exchange live fixes on MapLibre; record actual latency, accuracy, WebGL FPS, and battery delta.
  * Phase 1: 15 concurrent senders pass functional + bot load tests; cross-room & Kill Room security tests pass 100%; flare idempotency and retry tests pass 100%.
  * Phase 2: 30-minute locked-screen tests pass on physical Android & iOS devices before public `SAFE_TRIP` launch.
