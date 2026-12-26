---
# crate-sync-bg65
title: "No log rotation — crate-sync.log grows unbounded"
status: completed
type: task
priority: normal
created_at: 2026-08-02T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Problem

`src/utils/logger.ts` opens `data/crate-sync.log` with a plain append
`WriteStream` (`setLogFile`, lines 22-25) and never rotates, caps, or
compresses it. As of this writing the file is 382MB+ (`mise run
health:check` flags anything over 200MB). Growth is compounded by bugs like
bg64 that log the same line thousands of times, but even without that, an
unbounded file will eventually cause disk-space problems (see the
`health:check` free-disk-space check) and makes the log expensive to read.

## Fix direction

Add a basic size-based rotation/truncation strategy to `setLogFile`/`write`
in `src/utils/logger.ts` — e.g. roll over to `.1`/`.2` suffixes (or truncate)
once the file crosses a size threshold (a few hundred MB), similar to how
other services here handle bounded local state (e.g. slskd's
`retention.search` setting for `search.db`, see the 2026-07-07 incident
recorded in `docs/matching-changelog.md`/project memory).

## Key files

- `src/utils/logger.ts` — `setLogFile`, `write`
- `scripts/health-check.ts` — "Logs & disk/DB resources" section already
  flags an oversized log file and repeated-line loops on every run

## Fix — DONE 2026-08-03

Single-generation size-based rotation in `src/utils/logger.ts`: tracks
bytes written since `setLogFile()` opened the stream (seeded from the
existing file's real size via `statSync`, so a restart resumes the count
instead of pretending the file is empty), and once cumulative size crosses
`MAX_LOG_BYTES` (200MB — matches `health-check.ts`'s own 200MB warning
threshold, so rotation should always keep the active file below it) renames
the current file to `.1` (overwriting any prior `.1`) and opens a fresh
stream at the original path. A failed rename (e.g. file locked) is
swallowed, logged once to stderr, and logging resumes appending to the
still-oversized original file — the byte counter still resets afterward so
a persistently-failing rename doesn't retry (and re-log) on every single
write, which would have reintroduced bg64's exact repeated-log-line
pattern.

Updated `scripts/health-check.ts`'s log-size warning message, since "no
rotation exists" is no longer accurate.

## Tests

`src/utils/__tests__/logger.test.ts` — new "log rotation" suite: no
rotation on a fresh/small file, rotates and reopens once past the
threshold, does not re-rotate on the very next small write after a
successful rotation, and keeps logging without retry-spamming stderr when
the rename fails. `MAX_LOG_BYTES` exported for test use.

## Notes

- The live `data/crate-sync.log` was 365MB+ at fix time. This only takes
  effect once the running dev server process restarts and loads the new
  code (`tsx` here isn't running in watch mode) — did not restart it
  as part of this fix since that's a live-process action outside what was
  asked.
