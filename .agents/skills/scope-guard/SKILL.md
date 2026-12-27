---
name: scope-guard
description: "Guardrail: halts scope creep by stripping unapproved chat/photo/voice/carpool features and verifying every file matches the active ticket."
---
# /scope-guard — Anti-Bloat Scope Guard

Pause and audit the current working diff:
1. Which ticket (`T#.#`) in `docs/DEVELOPMENT_PLAN.md` owns every changed file? Revert anything outside the active ticket.
2. Are any forbidden features creeping in (general chat boxes, photo feeds, permanent GPS history, always-on voice calls, carpool matching, Redis/native code during Phase 1)? Strip them immediately.
3. Are all new packages OSI-permissive (MIT/Apache-2.0/BSD-3-Clause/ISC) and listed in `docs/TRD.md`?
Run `pnpm run gate` and report what was trimmed.
