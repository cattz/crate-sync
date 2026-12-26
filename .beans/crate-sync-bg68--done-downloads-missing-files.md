---
# crate-sync-bg68
title: "\"done\" downloads whose file has moved/vanished aren't swept globally"
status: completed
type: task
priority: normal
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Problem

Found via `mise run health:check`: 233 of 712 `downloads` rows marked `done`
have a `filePath` that no longer exists on disk (~33%). Sampled examples all
point at `.../Lexicon/Incoming/Unknown/<Artist> - <Title>.<ext>` — consistent
with Lexicon reorganizing/relocating files after import (it moves matched
tracks out of `Incoming/Unknown` into the real library structure), which
crate-sync's `filePath` column is never updated to reflect.

`src/services/match-health.ts`'s `reconcilePlaylistDownloads()` already
handles exactly this case (flips a `done` download back to `wishlisted` if
its Lexicon match died and the file is gone) — but it only runs per-playlist,
on-demand, via the "Re-scan" button (`POST /api/playlists/:id/rescan`).
There's no periodic/global sweep, so drift silently accumulates across the
whole library between manual Re-scans, and `health:check`'s missing-file
count doesn't distinguish "genuinely lost" from "Lexicon moved it and the
match is still fine" — it's a raw filesystem check.

## Fix direction

Two options worth considering (not mutually exclusive):
1. Generalize `reconcilePlaylistDownloads` into a library-wide sweep (new job
   type, or extend `library_verify`) instead of requiring a per-playlist
   Re-scan click.
2. Before treating a missing file as "lost," check whether the track still
   has a confirmed Lexicon match with a *different*, valid path (i.e. Lexicon
   moved it, nothing is actually wrong) — only re-wishlist when the Lexicon
   link is also dead, same condition `reconcilePlaylistDownloads` already
   uses.

## Key files

- `src/services/match-health.ts` — `reconcilePlaylistDownloads`,
  `revalidateLexiconMatches`, `cleanupSupersededPendingMatches`
- `src/jobs/handlers/lexicon-match.ts` — where the per-playlist reconcile is wired in
- `scripts/health-check.ts` — "Downloads pipeline" section counts missing
  files on every run (raw filesystem check, no Lexicon cross-reference)

## Fix — DONE 2026-08-03

Went with option 1 (generalize) + reused option 2's existing logic
(already implemented the right cross-reference, just scoped too narrowly):

- `reconcilePlaylistDownloads(db, playlistId, ...)` → `playlistId` is now
  `string | undefined` — omitting it sweeps every `done` download
  library-wide instead of filtering to one playlist. Per-playlist Re-scan
  callers are unaffected (still pass an explicit id).
- Wired the library-wide sweep into `handleWishlistRun` (`wishlist-run.ts`),
  which already runs hourly — fetches live Lexicon track ids and calls the
  generalized reconcile as a new step 3, best-effort (Lexicon unreachable
  just skips the sweep for that run, logged, tried again next hour).

Ran once against the live DB: 233 "done" rows had a missing file; **24
genuinely lost** (no live confirmed match) were re-queued as wishlisted,
**39 have the file still on disk** awaiting Lexicon re-import (left alone,
correct per the bean's core insight), and the remaining ~170 have a live
confirmed match — Lexicon just relocated the file, `filePath` is stale but
nothing is actually wrong, also correctly left alone.

## Tests

- `src/services/__tests__/match-health.test.ts` — new case: sweeps every
  playlist when `playlistId` is omitted, leaves rows with a live confirmed
  match untouched regardless of playlist.
- `src/jobs/__tests__/handlers.test.ts` — new `handleWishlistRun` case
  proving the library-wide sweep actually runs end-to-end from the job
  handler (done row with a dead match → wishlisted, `reconcileRequeued: 1`
  in the job result).
