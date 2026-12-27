# AI Agent Architecture & Documentation — RastaLive

**Document Version:** 1.0 | **Date:** 2026-12-22  
**Config Single Source of Truth:** `configs/agent.yaml`  
**Scope Boundary:** This document specifies TWO cleanly separated agent systems:
1. **Part A — Post-MVP Runtime AI Trip Co-Pilot & Safety Triage Agent (`Phase 4`, Strictly Opt-In):** Read-only TypeScript agent built on **Vercel AI SDK 7 (`ai` + `@ai-sdk/mcp`, Apache-2.0)** for plain-language bilingual guardian status summaries (English / Urdu / Roman Urdu) and false-alarm anomaly context. **Disabled by default through Phases 0–3 (`ADR-014`).**
2. **Part B — Development-Time AI Coding Agent Workflow (`Active Immediately`):** How Google Antigravity, Claude Code, Cursor, and official Next.js/Prisma skills execute RastaLive tickets with minimal planning overhead.

---

## Part A: Post-MVP Runtime AI Trip Co-Pilot (Phase 4 Only)

### A.1 Non-Negotiable Privacy & Safety Guardrails
1. **Zero LLM Calls in MVP (Phases 0–3):** `configs/agent.yaml` pins `post_mvp_copilot_agent.enabled: false`. Core convoy, Guide-Me, and Safe Trip tracking run 100% deterministically with zero LLM latency, cost, or hallucination risk.
2. **Read-Only MCP Tool Policy:** Every tool exposed to the AI agent MUST carry MCP `readOnlyHint: true` and execute strictly within the caller's verified room JWT scope.
3. **Zero Autonomous Safety Actions:** The AI agent NEVER auto-dials emergency services (`15`/`1122`/`130`), NEVER auto-kills a room, NEVER modifies invites, and NEVER fabricates coordinates or road ETAs.
4. **Abstention on Stale Data:** If a traveler's latest location age exceeds `60s` (`STALE`), the agent MUST abstain from describing live movement and explicitly report the exact `lastSeenAt` timestamp and signal uncertainty.
5. **No Permanent History Creation:** The agent reads ONLY the active ephemeral `TripSnapshot`, active `road_flares`, and active `safety_alerts` — never archiving raw GPS trails.

### A.2 Framework Selection: Vercel AI SDK 7 + MCP (Verified Dec 2026)
Because RastaLive's entire backend and web stack is ESM TypeScript on Node 24 LTS, **Vercel AI SDK 7 (`ai` + `@ai-sdk/mcp`, Apache-2.0)** is the cleanest Phase 4 fit:
- Provider-agnostic model routing (swap Gemini, Claude, GPT, or local/open models via config without rewriting orchestration).
- Native Zod 4 `outputSchema` validation guaranteeing typed structured responses.
- Native Model Context Protocol (`createMCPClient` over Streamable HTTP) with bounded step limits (`max_tool_steps: 4`) and explicit `toolApproval` hooks reading `readOnlyHint` / `destructiveHint` annotations.

### A.3 Phase 4 Runtime Diagram

```mermaid
flowchart LR
    GRD["Guardian / B2B Coordinator<br/>Asks: 'Is the van still moving?'"] -->|"Room-Scoped JWT"| ORCH["Bounded AI SDK 7 Orchestrator<br/>(generateText + Zod outputSchema<br/>maxSteps <= 4)"]
    ORCH -->|"Streamable HTTP MCP<br/>(readOnlyHint: true)"| MCP["RastaLive Read-Only MCP Server<br/>(apps/api/src/mcp/)"]
    MCP -->|"Deterministic Queries"| DB[("PostgreSQL + PostGIS<br/>Active Snapshot Only<br/>Zero History Archive")]
    ORCH -->|"Structured Bilingual Answer<br/>(English / Urdu / Roman Urdu<br/>+ Exact Timestamps & Caveats)"| GRD
```

### A.4 Deterministic Read-Only Tool Catalog (Phase 4)
| Tool Name | MCP Annotations | Deterministic Return Data |
| :--- | :--- | :--- |
| `get_trip_snapshot` | `readOnlyHint: true` | Room mode, status, freshness ages, direct distance to destination, viewer count. |
| `get_active_flares` | `readOnlyHint: true` | Active `CHAI`, `FUEL`, `PUNCTURE`, `TRAFFIC`, `WAIT_UP`, `REACHED` flares with timestamps. |
| `get_safety_anomalies` | `readOnlyHint: true` | Open advisory `OFF_ROUTE`, `UNPLANNED_STOP`, `LOW_BATTERY`, or `SIGNAL_LOST` records. |
| `explain_freshness_state` | `readOnlyHint: true` | Deterministic classification (`LIVE`, `WEAK_SIGNAL`, `STALE`) + exact `lastSeenAt` age in seconds. |

**Example Grounded Use Case (False-Alarm Triage):** When a guardian sees an `UNPLANNED_STOP` advisory, the Co-Pilot calls `get_active_flares` and `get_trip_snapshot`, observes that the traveler tapped a `CHAI` flare 6 minutes ago with `LIVE` battery `74%`, and returns a grounded bilingual note: *"Last updated 8 seconds ago. Stationary for 6 minutes — the traveler posted a Chai Stop flare 6 minutes ago. This is an advisory note; please call or check in directly if unsure."*

---

## Part B: Development-Time AI Coding Agent Workflow (Active Now)

1. **Always-On Constitution (`AGENTS.md`):** Global engineering rules (< 24 KB, zero YAML frontmatter) loaded into every coding session.
2. **Flat Scoped Rules (`.agents/rules/*.md`):** Four focused rule files enforcing anti-stalking security, geospatial/dual-delivery semantics, strict TypeScript/Prisma 7, and anti-bloat boundaries.
3. **On-Demand Phase & Guardrail Skills (`.agents/skills/<name>/SKILL.md`):** Invoked as `/bootstrap`, `/phase-0-geosync-poc`, `/phase-1-web-mvp`, `/phase-2-native-safetrip`, `/audit-security-privacy`, `/audit-geospatial`, `/scope-guard`, and `/docs-sync`.
4. **Official Ecosystem Agent Skills (Optional):** Install Next.js 16.5 official performance skill (`npx skills add vercel/next.js --skill next-performance`) for automated Turbopack bundle & latency audits.
5. **Automated Consistency Gate (`scripts/check_consistency.mjs`):** Validates structural, Prisma 7, PostGIS, anti-stalking, and documentation invariants on every commit.
