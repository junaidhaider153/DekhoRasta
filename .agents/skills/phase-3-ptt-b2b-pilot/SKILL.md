---
name: phase-3-ptt-b2b-pilot
description: "Phase 3 Field Pilot, Load Scaling & Optional PTT (T3.1-T3.4): 15/30/50 bot load tests, M-2/M-3 highway battery QA, optional MicRelay PTT burst integration, and B2B2C branded trip rooms."
---
# /phase-3-ptt-b2b-pilot — Highway QA, Load Proof & B2B2C Pilot

Read `docs/TESTING_STRATEGY.md` (§3–§5) and `docs/ROADMAP.md`.
1. **T3.1:** Run `scripts/fake_drivers.mjs` at 15, 30, and 50 active senders + flare bursts + reconnect storms; record CPU/RAM/DB metrics in `reports/load_test_results.md`.
2. **T3.2:** Execute controlled multi-run battery & cellular handover QA on M-3 (Lahore–Faisalabad), M-4, M-2, and urban streets; publish `reports/pakistan_field_qa.md`.
3. **T3.3:** (Optional, only if MicRelay WebRTC PTT module is field-proven) Integrate 1-tap Push-to-Talk convoy voice bursts (ADR-009; never always-on group calls).
4. **T3.4:** Add B2B2C branded trip-room theming & organizer multi-room console for tour operators and university/office transport pilots (`RQ-08`).
