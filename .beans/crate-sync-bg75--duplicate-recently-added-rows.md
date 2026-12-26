---
# crate-sync-bg75
title: "Duplicate rows in Dashboard \"Recently Added to Lexicon\""
status: completed
type: bug
priority: high
created_at: 2026-08-05T00:00:00Z
updated_at: 2026-08-05T00:00:00Z
---

## Problem

Dashboard screenshot shows "Trovaire — Oh How Lovely" appearing 11 times in
the last ~20 "Recently Added to Lexicon" rows, several for the exact same
playlist ("DJP/Liked/2601-Back") with timestamps minutes apart.

Confirmed against the live DB: this track alone has **14** `downloads` rows
with `status: "done"` across just 2 playlists, with fresh `completedAt`
timestamps still being added today (minutes before investigation, not
historical). Scoped it: **207 track+playlist pairs** have more than one
`done` row, **311 surplus duplicate rows** out of 1332 total `done` rows
(~23%).

## Root cause

`GET /api/downloads/recent` (`src/api/routes/downloads.ts:15-34`) lists the
last 50 `done` rows with no dedup — a faithful reflection of what's
actually in the table, so the bug is upstream.

`placeSyncMatch` (`src/jobs/handlers/search.ts:243-313`) records a local
source match as done by calling `findReusableDownloadRow(db, trackId,
playlistId)` (line 293) to find a row to update, or inserts a new one.
That helper (lines 37-60, added in bg67) deliberately filters `ne(status,
"done")` — correct for its *other* call site (`addToWishlist`, where
reusing a `done` row would wrongly clobber a completed download with retry
bookkeeping) but wrong here: when a track is searched again and the same
local file is found again, there is no longer any non-done row to find, so
every re-run inserts a brand new `done` row instead of refreshing the
existing one.

This track keeps getting re-searched because its Spotify→Lexicon match
never resolves to `confirmed` — it has two `pending` matches (targets 7919
and 6990, never reviewed) — so `handleSearch`'s Phase 0 "already has a
confirmed match, skip" check (lines 108-145) never fires, and every
`lexicon_match` re-run that still sees it as unmatched queues another
`search` job, which finds the file already on disk and "places" it again.
**That churn is real but out of scope here** — this bean is about the
write bug that turns each redundant placement into a permanent duplicate
row, not about why the placement keeps recurring (worth its own bean if it
turns out to be more than review backlog).

## Fix direction

`placeSyncMatch` should reuse an existing `done` row for the same
`(trackId, playlistId)` instead of always inserting — extend
`findReusableDownloadRow` with an `includeDone` option used only from this
call site (`addToWishlist`'s behavior must not change). Converge the 311
existing surplus rows with a backfill script (keep newest per pair, delete
the rest), same pattern as bg67's `backfill-duplicate-download-rows.ts`.

## Key files

- `src/jobs/handlers/search.ts` — `findReusableDownloadRow` (37-60),
  `placeSyncMatch` (243-313)
- `src/api/routes/downloads.ts:15-34` — the read endpoint (confirmed not
  the bug, no change needed)
- `scripts/backfill-duplicate-download-rows.ts` — bg67's precedent for the
  cleanup script shape

## Fix — DONE 2026-08-05

- `findReusableDownloadRow` gained an `includeDone` option (default off, so
  `addToWishlist`'s call site — where reusing a `done` row would wrongly
  clobber a completed download — is unaffected). `placeSyncMatch` now calls
  it with `includeDone: true`, so re-placing an already-placed file updates
  the existing `done` row instead of inserting a new one.
- `scripts/backfill-duplicate-done-rows.ts` (`mise run
  downloads:backfill-duplicate-done`) converged the pre-existing backlog:
  **221 track/playlist pairs had duplicates, 340 surplus rows deleted**
  (1567 → 1227 total download rows). Scope check before the fix: 207 pairs,
  311 surplus, ~23% of all `done` rows were duplicates.
- **Follow-up repair, same script**: convergence can delete the exact row a
  *pending* placed-file review match (`targetType: "soulseek"`) points at,
  since the convergence has no knowledge of that reference. Found 27
  matches whose `targetId` no longer resolved after the first backfill run
  — 24 were `confirmed`/`rejected` (terminal, `targetId` never re-read
  afterward, left alone) but 3 were `pending` (still shown in Review;
  Confirm/Reject and audio playback would have silently no-op'd or 404'd).
  Added a repair pass to the same script: re-points a dangling pending
  match to the surviving row with the same file path for the same track.
  All 3 repaired, 0 left dangling. Re-run confirms idempotent (0
  duplicates, 0 dangling, both times run twice in a row).

Root-cause churn (this track's Lexicon match never resolving to
`confirmed`, so `lexicon_match` keeps re-queuing `search` jobs that keep
re-placing the same file) is **not** fixed — only the symptom (duplicate
rows) is. Worth its own bean if it turns out to be more than review
backlog; 1 track+playlist pair had already re-duplicated by the time of
the final verification pass minutes after the backfill, confirming the
churn is real and ongoing, just no longer destructive.

## Tests

`src/jobs/__tests__/search-dedup.test.ts` — 4 new cases for
`includeDone`: still excludes `done` by default (unchanged
`addToWishlist` behavior), returns/reuses a `done` row when set,
converges repeated `done` rows for the same pair (reproduces the report),
prefers a `done` row over an older non-done row.
