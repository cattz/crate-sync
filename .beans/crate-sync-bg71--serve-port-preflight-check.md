---
# crate-sync-bg71
title: "serve: pre-flight port check instead of async EADDRINUSE crash"
status: completed
type: task
priority: normal
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Problem

Starting `serve` while another instance holds the port produced a raw
`EADDRINUSE` stack trace — and worse, the crash arrives *asynchronously*:
`startServer` had already returned and the job runner had already started,
so the doomed second instance raced the live one for queued jobs (this
morning's log shows it completing an orphan-rescue sweep before dying).

Twice in twelve hours an orphaned dev server (the `mise run dev` →
`pnpm exec tsx` → `node` chain doesn't reliably take the child down)
held :3100 and made restarts fail confusingly. Sibling of [[bg70]]
(crate-sync-bg70), where the same orphaned stale process silently failed
`download_scan` for weeks against a migrated schema.

## Fix

`src/commands/serve.ts` now probes the port before starting anything:

- `isPortInUse(port)` — binds a throwaway server the same way the real one
  would; EADDRINUSE → occupied.
- `findListenerPid(port)` — best-effort `lsof` lookup.
- Occupied → exit code 1 with:
  `Another instance is already listening on port 3100 (PID 41119).`
  `Stop it first (kill 41119) or start on a different port: serve --port <port>.`
- Nothing else starts: no job runner, no race.

Verified end-to-end (spawned `serve --port 3199` against a live listener:
exit 1, correct PID in message). 4 unit tests in
`src/commands/__tests__/serve-port-check.test.ts`.

## Left for bg70

Health-check failure-rate signal and process-freshness (migration newer
than process boot) warnings — this bean only fixes the startup collision.
