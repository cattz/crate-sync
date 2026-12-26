---
# crate-sync-bg59
title: Stop downloading tracks that already have a confirmed Lexicon match
status: completed
type: bug
priority: high
created_at: 2026-07-08T00:00:00Z
updated_at: 2026-07-08T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul (follow-up)

## Problem

Once a track enters the download pipeline ("not found" at match time),
nothing ever re-checks the matches table. A match confirmed later — via
review UI, library growth, or re-match — never revokes the queued
download. The wishlist retries it for months and each success imports a
DUPLICATE file into Lexicon.

Field evidence (2026-07-08): "Lou's Tune - Live Version" wishlisted at
18:52, match confirmed 19:12 the same evening (2026-04-02), then 8 more
download attempts over three months. 75 tracks were active in the
download pipeline despite confirmed matches.

## Fix

1. wishlist-run: skip + delete wishlisted rows whose track has a
   confirmed Lexicon match (mirrors the done-row guard). Reported as
   `alreadyMatched` in the job result.
2. search handler: a search job for a confirmed-match track completes
   as skipped ("already matched") and cleans up non-done download rows —
   catches queued jobs and candidate-rotation re-searches.
3. Rejected matches must NOT block downloads ("Reject & Download" flow).
4. One-off cleanup of the 75 stale active rows (cancel in-flight
   transfers first).

## Outcome (2026-07-08)

Implemented (renumbered from bg56 to avoid collision with the
matching-improvements epic). Guards in wishlist-run (alreadyMatched
counter) and the search handler (skipped: already_matched + row
cleanup); rejected matches still download. Live cleanup: 131 active
rows for 75 confirmed-match tracks deleted. Discovered 458 historical
confirmed-match downloads (432 files / 8GB still on disk) pending a
separate decision. Suite at 579 passing.

## Tests (required — destructive DB state)

- Wishlisted row + confirmed match → row deleted, no search job.
- Search job for confirmed-match track → completes skipped, no Soulseek
  search, download row cleaned.
- Rejected match does not block the search.
