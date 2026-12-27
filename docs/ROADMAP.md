# Development Roadmap — RastaLive

**Document Version:** 1.3 | **Date:** 2026-12-22  
**Core Sequencing Rule:** pass the real-phone test (Gate G0) BEFORE building room UI. No locked-screen `SAFE_TRIP` claims before Phase 2 testing.

---

## 1. Phase-by-Phase Execution Plan

| Order | Deliverable | Priority | Rough effort | Exit gate |
| :---: | :--- | :---: | :---: | :--- |
| 1 | Walking skeleton deployed (T0.0–T0.1) | **P0** | 1 day | Both apps load on a phone |
| 2 | Two-phone live map (T0.2–T0.6) | **P0** | 3 days | **G0** |
| 3 | Release 0.1: `CONVOY` (T1.1–T1.10) | **P0** | ~13.5 days | Security tests green, real 2-car drive |
| 4 | Release 0.2: `GUIDE_ME` (T1.11) | **P0** | 1.5 days | Guide flow on phones |
| 5 | Demo mode, receipts, route line | P1 | as needed | User feedback |
| 6 | Native sender + `SAFE_TRIP` | P2 | estimate after launch | Locked-screen tests |
| 7 | Load proof, highway QA, pilot | P2 | estimate after Phase 2 | Measured reports |
| 8 | Opt-in AI Co-Pilot | P3 | post-pilot | Privacy review and evals |

Tickets and implementation steps: `DEVELOPMENT_PLAN.md`.

---

## 2. Solo Working Rhythm

- One ticket, one branch, one fresh Antigravity chat.
- Bots for daily testing; a real phone at the end of every UI or GPS ticket.
- Deploy at least every two tickets so deployment problems stay small.

---

## 3. Scope Cut List (If Timeline Compresses)

Cut in this order: manifest/icons → QR code (copy/WhatsApp link is enough) → sound and vibration (keep the banner) → `GUIDE_ME` (ship `CONVOY` alone). **Never cut** Kill Room, expiry purge, role-from-invite, flare durability, stop sharing, position-age honesty, privacy text or the `SAFE_TRIP` block.

---

## 4. Risks to Watch

| Risk | Early signal | Response |
| :--- | :--- | :--- |
| Drivers leave the browser for navigation | G0 interviews | Passenger/mounted use, or native sender earlier |
| Existing apps already good enough | T0.0 trial | Narrow to the differentiator that users name |
| AI agent drifts or over-builds | Diff touches unrelated files | `/scope-guard`, revert, smaller ticket |
| Hosting cost or abuse | Usage alerts | Spend limit, caps, `TRIP_CREATION_DISABLED` |

---

## 5. Cross-Project Note (MicRelay → RastaLive)

Phases 0–2 have **no dependency** on MicRelay. Only optional Phase 3 push-to-talk does (ADR-009).
