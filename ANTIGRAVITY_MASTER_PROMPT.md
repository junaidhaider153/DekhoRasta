# Antigravity Master Prompt — RastaLive (v1.4)

Reusable prompts live as **Skills** in `.agents/skills/<name>/SKILL.md`, invoked as `/<name>`. `AGENTS.md` and `.agents/rules/*.md` load automatically. Full setup notes: `docs/ANTIGRAVITY_GUIDE.md`.

## How to Work (Minimize Planning Overhead, Ship Fast)
1. Open `rastalive/` as the workspace root in Google Antigravity (or Claude Code / Cursor).
2. Run **`/bootstrap`** once to verify Node `>=24.11` LTS, pnpm, Docker PostGIS, `.env`, and `node scripts/check_consistency.mjs`.
3. Execute **one phase skill at a time**, starting with **`/phase-0-geosync-poc`** (prove 2 real cellular phones gliding smoothly on MapLibre + Socket.IO BEFORE building full UI).
4. Start every ticket with `/plan` using the prompt in `docs/DEVELOPMENT_PLAN.md` §8. Approve the plan ONLY if every touched file belongs to the active ticket in `docs/DEVELOPMENT_PLAN.md`.
5. After every ticket: run `pnpm run gate`, inspect the diff, and commit with the ticket ID `[T#.#]`.
6. Invoke `/audit-security-privacy`, `/audit-geospatial`, or `/scope-guard` whenever scope drifts or security/geospatial code changes.

## Skill Index

| Skill | Use When | Tickets |
| :--- | :--- | :--- |
| `/bootstrap` | Day 0, right after unzip/clone | T0.0 |
| `/phase-0-geosync-poc` | Prove 2 real phones gliding on MapLibre + Socket.IO over 4G | T0.1–T0.6 |
| `/phase-1-web-mvp` | Room lifecycle, QR/links, CONVOY, Flares, Kill Room, then GUIDE_ME | T1.1–T1.11 |
| `/phase-2-native-safetrip` | Expo native sender (Android/iOS background GPS), SAFE_TRIP guardian engine | T2.1–T2.6 |
| `/phase-3-ptt-b2b-pilot` | Optional MicRelay PTT bursts, M-2/M-3 highway QA, B2B2C tour/van pilot | T3.1–T3.4 |
| `/phase-4-ai-copilot` | Post-MVP opt-in AI Trip Co-Pilot & Safety Triage (Vercel AI SDK 7 + MCP) | T4.1–T4.4 |
| `/audit-security-privacy` | Before merging ANY invite, Safe Trip, Kill Room, or persistence change | guardrail |
| `/audit-geospatial` | Before merging ANY GPS filter, distance, corridor, or flare durability change | guardrail |
| `/scope-guard` | Pause and strip chat/photo bloat or unapproved dependencies | guardrail |
| `/docs-sync` | Sync `configs/*.yaml`, Prisma/SQL, `@rastalive/contracts`, and `docs/` | guardrail |

## Phase 1 Web MVP Fast Track
To launch the zero-install Web MVP (`CONVOY` + `GUIDE_ME`) as quickly as possible, stop at **Tier A (`T0.0`–`T1.11`)**. Do NOT touch `/phase-2-native-safetrip`, `/phase-3-ptt-b2b-pilot`, or `/phase-4-ai-copilot` until Phase 1 passes real 2-car city/motorway verification. See `docs/MVP_FAST_TRACK.md`.
