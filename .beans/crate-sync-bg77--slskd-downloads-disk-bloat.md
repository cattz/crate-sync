---
# crate-sync-bg77
title: "slskd/data/downloads grew to 193GB — file retention never configured"
status: completed
type: chore
priority: high
created_at: 2026-08-11T00:00:00Z
updated_at: 2026-08-11T00:00:00Z
---

## Problem

`slskd/data` reached 209GB: 193GB in `downloads/` (7,936 folders, 10,417
files, oldest since April), 13GB in `data/` (mostly `search.db`, already
governed by the July 7 search-retention fix), 2.8GB in `incomplete/`.

Not a crate-sync bug — crate-sync's pipeline only ever moves out the *one*
matched track from a completed transfer (by design: it never auto-deletes
anything else, only through the reviewed Downloads-UI "Delete File" flow).
That's fine as long as something else prunes the rest. slskd ships exactly
that: `retention.files` (a 30-minute recursive sweep,
`Application.cs:PruneFiles`, deletes individual files — not whole
directories — whose last-access time exceeds a configured window). It was
never configured — `slskd/data/slskd.yml` only ever had `retention.search`
set (from the earlier search.db-bloat fix), never `retention.files`.

## Investigation

- Confirmed via slskd's own source (`~/Repos/Music/slskd`,
  `src/slskd/Application.cs:1230-1283`) that `PruneFiles()` runs every 30
  minutes (`Clock_EveryThirtyMinutes`), recursively enumerates
  `Options.Directories.Downloads`/`Incomplete`, and deletes files whose
  `LastAccessTimeUtc` is older than `retention.files.complete` /
  `.incomplete` (minutes) — file-level, not directory-level, so it
  composes cleanly with crate-sync's own move-out and the existing "Clean
  Empty Dirs" button for the folders left behind.
- Confirmed `shares.directories` is not configured in `slskd.yml` — slskd
  isn't re-serving `downloads/` to other Soulseek peers, so pruning it
  doesn't affect upload ratio/reciprocity.
- Confirmed active config (`grep -v '^\s*#'`) only had `retention.search:
  1440` — `retention.files` was entirely absent, not just left at a
  default (there's no default; it's opt-in, `~` = retain indefinitely if
  unset per the example config's comment).

## Fix

Added to `slskd/data/slskd.yml`:
```yaml
retention:
  search: 1440       # existing
  files:
    complete: 2880    # 2 days — buffer for the webhook move-out + review
    incomplete: 10080  # 7 days — abandoned partial transfers
```
Container restarted to pick up the config. First sweep runs within 30
minutes; expect the bulk of the 193GB reclaimed shortly after since almost
everything on disk is far older than 2 days.

## Result

Config applied, container restarted cleanly (`Options reconfigured
successfully`, no errors). Fully reclaimed within the same session —
first check after restart already showed a partial sweep in progress,
a few minutes later it had finished:

| | Before | Partial sweep | Fully swept |
|---|---|---|---|
| `downloads/` | 193GB | 156GB | **97MB** |
| `slskd/data` total | 209GB | 170GB | ~24GB (mostly `search.db`) |
| files in `downloads/` | 10,417 | 7,768 | — |
| folders in `downloads/` | 7,936 | 7,937 (unchanged) | — |

Folder count staying flat while file count dropped confirms the mechanism
worked exactly as expected (file-level deletion, not directory removal;
`data/*.download` currently active transfers untouched).

Added `slskd downloads/ dir size` tracking to `mise run health:check`
(new `duBytes()` helper, `SLSKD_DOWNLOADS_DIR` constant, WARN >30GB /
CRITICAL >100GB, snapshot+delta tracked like `search.db size` already
was) so this class of drift is caught automatically going forward instead
of by chance observation.

## Follow-up (separate, not fixed here)

`health:check` also flagged `search.db` at 1.35GB — CRITICAL threshold,
despite `retention.search: 1440` already being configured since the July
7 incident. Worth its own investigation (why isn't the existing search
retention keeping it down) but out of scope for this bean, which was
about `downloads/` specifically.

## Key files

- `slskd/data/slskd.yml` — the config
- `~/Repos/Music/slskd/src/slskd/Application.cs:1230-1283` — `PruneFiles`,
  the mechanism (reference only, not part of this repo)
- `scripts/health-check.ts` — candidate follow-up: add downloads/ dir size
  tracking
