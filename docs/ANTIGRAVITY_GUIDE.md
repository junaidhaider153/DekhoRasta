# Antigravity & AI Coding Agent Guide — RastaLive

**Version:** 1.3 | **Date:** 2026-12-22 | Antigravity changes often; check its docs if a menu or command differs.

---

## 1. How Antigravity Loads This Package

| Mechanism | Location | Behavior |
| :--- | :--- | :--- |
| **Always-On Constitution** | `AGENTS.md` (no frontmatter) | Loaded into every conversation |
| **Scoped Rules** | `.agents/rules/*.md` (flat; subfolders ignored) | Needs `trigger`: `always_on`, `glob`, `model_decision` or `manual`. A wrong value is ignored silently |
| **Skills** | `.agents/skills/<name>/SKILL.md` | Invoked via `/<name>` |
| **Validator** | `scripts/check_consistency.mjs` | Checks limits, privacy invariants and document drift |

Limits: 24,000 bytes per rule file, and keep all always-on rules small (guides report a combined budget of about 20,000 tokens). Workflows were retired in October 2026; this package uses skills only.

> Never add `.agents/` to `.gitignore`.

---

## 2. One-Time Setup

1. Open `rastalive/` (not its parent) as the project.
2. Keep command approval on (request review). Do not use any skip-permissions option in this repo.
3. The terminal sandbox has no network by default: expect to approve `pnpm install`, `docker`, migrations and deploys.
4. Never paste production secrets into a chat. The agent may read `.env.example`; keep real production values only in the hosting dashboard.
5. Run `/bootstrap`.

---

## 3. Per-Ticket Loop

1. Fresh chat. Paste the prompt in `DEVELOPMENT_PLAN.md` §8 (it uses `/plan`).
2. Read the plan. Reject files outside the ticket, new dependencies not in `TRD.md`, or skipped tests.
3. For an unclear ticket, run `/grill-me` first so the agent asks you questions.
4. After implementation: `pnpm run gate`, read the diff, test on a phone, commit `[T#.#]`.
5. Before merging room, invite, purge, GPS or flare code run `/audit-security-privacy` or `/audit-geospatial`.

Use the browser agent for UI checks, but it cannot replace a real moving phone.

---

## 4. Optional Ecosystem Skills

```bash
npx skills add vercel/next.js --skill next-performance
```

Third-party skills run with your agent's permissions: read them before installing.
