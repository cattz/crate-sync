---
# crate-sync-bg72
title: "Dev tasks invoke tsx/vite directly (drop pnpm exec layer)"
status: done
type: task
priority: normal
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Change

`mise.toml`: `[tasks.dev]` runs `node_modules/.bin/tsx` directly (was
`pnpm exec tsx`), `[tasks."dev:web"]` runs `node_modules/.bin/vite`
directly (was `pnpm dev`, i.e. pnpm-run → vite). Motivated by two orphaned
dev servers in twelve hours holding :3100/:5173 ([[bg71]], [[bg70]]).

## What verification actually showed

Empirical signal tests on a spare port (start serve, signal the wrapper
ROOT only, check for a leftover listener):

| Signal to root | `pnpm exec tsx` | direct `tsx` |
|---|---|---|
| SIGTERM | child dies (clean) | child dies (clean) |
| SIGHUP  | child dies (clean) | **orphan left** — tsx does not forward HUP |

So this change is a simplification (shorter process tree, one less layer),
NOT the orphan fix it was hoped to be. Normal terminal close delivers HUP
to the whole foreground process group and both shapes die cleanly; the
orphan case is "only the root got signaled", and that survives any
wrapper-layer surgery.

## Actual protection layers

- bg71's pre-flight port check: a collision now exits cleanly with the
  PID before the job runner starts (the safety net that matters).
- Proposed, not yet implemented: an orphan watchdog in `serve` — poll
  `process.ppid`; when it becomes 1 (reparented to launchd/init), log and
  gracefully shut down. That is the only mechanism that kills an
  already-orphaned server regardless of how the wrapper died. Needs an
  escape hatch (env var) for anyone intentionally daemonizing.
  Blocked-ish: `serve.ts` currently carries unrelated in-progress bg70
  work (boot marker), so wiring this waits until that lands.
