---
# crate-sync-bg70
title: "download_scan silently failed 100% for ~4 weeks after a live schema migration (stale process)"
status: proposed
type: task
priority: normal
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Problem

Found via `mise run health:check`: `download_scan` jobs had been failing on
**every single invocation** (~every 60s) with `no such column: "soulseek_path"`
continuously since 2026-07-08 — confirmed still happening at the moment the
health check ran today, 2026-08-03. A second variant
(`no such column: downloads.slskd_username`) hit a different ~1-hour window
on 2026-08-02.

Root cause, confirmed empirically (a fresh isolated script reproduced no
error; killing and restarting the long-running dev server made the failures
stop immediately): `tsx` runs the server without watch/hot-reload, so a
long-lived process keeps whatever code (and whatever Drizzle schema
definitions) it loaded at boot. The `ms01` migration renamed/dropped
`soulseek_path`/`slskd_username`/`slskd_filename` in favor of
`source_key`/`source_meta` on the live DB file, but the *already-running*
server process never reloaded `src/db/schema.ts` — it kept querying the old
column names against a table that no longer had them, forever, until
restarted. Not a logic bug in `download-scan.ts` itself; nothing to fix
there. The job's own error handling correctly marked each attempt failed
without crashing the process, which is exactly why this went unnoticed for
weeks — a single log line's worth of "Job failed" every 60s, easy to miss.

## Why this matters going forward

1. **`health:check`'s Jobs section only reports raw done/failed counts per
   type, not failure *rate***. A job type failing 100% of every attempt for
   a month looked the same in the report as a job type with a normal
   occasional-failure rate, just with a bigger failed number. A rate-based
   check (e.g. "last N attempts of type X: all failed") would have caught
   this immediately instead of requiring a full incident investigation.
2. **No visibility into "this process needs a restart."** Every job-failure
   log line only carried `err.message` (fixed as a diagnostic step during
   this investigation — `src/jobs/runner.ts`'s `processJob` catch block now
   also logs `err.stack`, which made root-causing this incident far faster;
   worth keeping permanently). Nothing surfaces *why* a restart would help,
   or that one is overdue after a schema-changing migration.

## Fix direction

- `scripts/health-check.ts` Jobs section: add a failure-rate signal, e.g.
  flag when a job type's most recent N attempts (or all attempts within the
  last hour) are 100% failed — CRITICAL, since that's a "something is
  structurally broken, not just flaky" signature distinct from a normal
  failure count.
- Consider a lightweight process-freshness signal: compare the server's boot
  time against the latest applied migration's timestamp (already tracked by
  drizzle's migrations table) and warn if a migration landed after the
  process started — the same class of gap as the existing memory note that
  fingerprint-verification config changes need a restart to take effect.

## Key files

- `src/jobs/runner.ts` — `processJob`'s catch block (now logs `err.stack`
  alongside `err.message`)
- `scripts/health-check.ts` — Jobs section, where a failure-rate check would
  live
- `src/db/schema.ts` / `src/db/migrations/` — the `ms01` migration that
  renamed the columns
