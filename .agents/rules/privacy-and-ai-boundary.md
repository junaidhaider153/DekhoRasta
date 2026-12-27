---
trigger: always_on
description: "Latest-location-only persistence (ADR-006), anti-bloat guard (ADR-003), and Phase 4 AI gate (ADR-014)."
---
# Privacy, Anti-Bloat & Post-MVP AI Rules

1. **No Permanent GPS Trails (ADR-006):** Never add a `location_history` table for consumer ephemeral rooms. Active coordinates live only in the single rolling row per participant in `live_locations`.
2. **Anti-Bloat Boundary (ADR-003):** Reject general chat rooms, multi-photo chat feeds, social profiles, always-on group voice calls, and stranger carpool matching.
3. **Phase 4 AI Gate (ADR-014):** `configs/agent.yaml` MUST keep `post_mvp_copilot_agent.enabled: false` through Phases 0–3. Zero LLM calls in MVP.
4. **No Autonomous Safety Actions:** Even in Phase 4, AI tools MUST be read-only (`readOnlyHint: true`), require human approval for any state change, and NEVER auto-dial emergency services or auto-kill rooms.
