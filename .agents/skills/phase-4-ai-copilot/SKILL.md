---
name: phase-4-ai-copilot
description: "Phase 4 Post-MVP Opt-In AI Trip Co-Pilot (T4.1-T4.4): Vercel AI SDK 7 + read-only MCP tools for bilingual guardian status summaries and false-alarm anomaly context."
---
# /phase-4-ai-copilot — Post-MVP Opt-In AI Trip Co-Pilot

STOP if Phases 0–2 are not signed off! Read `docs/AI_AGENT_ARCHITECTURE.md` and `configs/agent.yaml` first.
1. Verify `post_mvp_copilot_agent.enabled` opt-in gate, zero historical GPS archival, and strict read-only tool policy (`readOnlyHint: true`).
2. **T4.1:** Expose read-only RastaLive MCP server (`apps/api/src/mcp/`) providing `get_trip_snapshot`, `get_active_flares`, `get_safety_anomalies`, and `explain_freshness_state` scoped strictly to an authorized session token.
3. **T4.2:** Build bounded Vercel AI SDK 7 (`ai` + `@ai-sdk/mcp`) orchestrator generating typed bilingual (English / Urdu / Roman Urdu) guardian status summaries citing exact timestamps and abstaining when location is `STALE`.
4. **T4.3:** Add false-alarm context explainer (correlating stationary stops with active `CHAI`/`FUEL`/`TRAFFIC` flares without claiming certainty).
5. **T4.4:** Add adversarial evaluation tests (`tests/evals/`) proving zero fabricated coordinates, zero autonomous emergency dispatch, and zero cross-room data access.
