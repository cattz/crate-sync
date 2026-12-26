---
# crate-sync-bg73
title: "Orphan watchdog: serve shuts itself down when its launcher dies"
status: completed
type: task
priority: normal
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Problem

Twice in twelve hours an orphaned dev server kept holding :3100 after its
launcher died — invisible, and in the [[bg70]] incident running stale
schema code against a migrated DB for weeks. Investigation along the way
(bg72, reverted) showed signal-forwarding fixes can't solve this:

- SIGTERM to the wrapper root cleans up fine in both `pnpm exec tsx` and
  direct-tsx shapes — plain kills were never the problem.
- The orphan case is the wrapper dying WITHOUT group signal delivery
  (SIGKILL, missed HUP, crash). No layer-dropping helps: something above
  us dies, we never hear about it.
- A naive `process.ppid === 1` check also fails in dev: tsx keeps a runner
  process between the wrapper and the server, so the *runner* gets
  reparented to PID 1 while our own ppid still points at it (verified
  empirically — the first e2e test left an orphan).

## Fix

`src/utils/orphan-watchdog.ts`, started by `serve` after binding:

- Every 15s, walk the ancestor chain via `ps -o ppid=,comm=`. Orphaned =
  the walk reaches PID 1 through nothing but launch plumbing
  (node/tsx/pnpm/npm/sh/bash/dash). A live non-wrapper ancestor
  (interactive shell, mise, pm2, …) → healthy. Any ps failure → healthy
  (never kill the server on flaky evidence).
- On orphaned: log + graceful self-SIGINT (reuses the normal shutdown
  path: job runner stops, cleanups run).
- Escape hatches: `CRATE_SYNC_NO_ORPHAN_EXIT=1`, or starting with ppid
  already 1 (nohup/launchd daemonizing) — both disable it.

Companion fix in `src/utils/shutdown.ts`: graceful shutdown now force-exits
after 10s if a cleanup hangs — a wedged cleanup (e.g. job runner waiting on
a stuck job) is one plausible way the original orphans survived their
Ctrl-C in the first place.

## Verification

- 9 unit tests (ancestry classification with fake ps tables, one-shot
  firing, escape hatches, stop()).
- End-to-end: started serve behind a throwaway `sh` wrapper, SIGKILLed the
  wrapper (worst case — nothing can forward that), confirmed the server
  detected the orphaned chain and released the port within one poll cycle;
  the same run confirms no self-termination while a real ancestor lives.
- Full suite 793 green.

## Notes

- Takes effect for any serve started from this commit on; already-running
  old servers still need a manual kill (bg71's pre-flight check reports
  their PID).
- The bg72 mise change (dropping `pnpm exec`) was reverted as useless —
  its empirical findings are preserved above.
