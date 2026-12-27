# MVP Fast Track — Start Building RastaLive Today

**Document Version:** 1.3 | **Date:** 2026-12-22

---

## 1. Today

Install Git, Node 24 LTS, Docker Desktop and Antigravity. Then, in the `rastalive/` folder (the commands work in PowerShell, bash and zsh):

```bash
corepack enable                      # provides the pinned pnpm (on Windows, use an Administrator terminal)
node -v                              # 24.x
cp .env.example .env                 # then fill the two secrets (command is inside the file)
node scripts/check_consistency.mjs
git init
git add .
git commit -m "docs: v1.4 baseline"
```

Open `rastalive/` in Antigravity and run `/bootstrap`, then start ticket T0.0 from `DEVELOPMENT_PLAN.md`.

---

## 2. Vertical Slices

| Slice | Tickets | Proof |
| :--- | :--- | :--- |
| **0** | T0.0–T0.6 | Two real phones move on one deployed map |
| **1** | T1.1–T1.4 | Create on one phone, join on another, both move |
| **2** | T1.5–T1.7 | Flares, kill, expiry and removal work |
| **3** | T1.8–T1.10 | Release 0.1 driven on the road |
| **4** | T1.11 | Guide pins: release 0.2 |

---

## 3. Do Not Build Yet

Redis, native app, routing proxy, geocoding, demo-mode UI, flare receipts, accounts, chat, AI, service-worker caching.
