---
# crate-sync-bg65
title: "No log rotation — crate-sync.log grows unbounded"
status: proposed
type: task
priority: normal
created_at: 2026-08-02T00:00:00Z
updated_at: 2026-08-02T00:00:00Z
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
