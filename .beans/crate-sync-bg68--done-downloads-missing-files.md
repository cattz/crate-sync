---
# crate-sync-bg68
title: "\"done\" downloads whose file has moved/vanished aren't swept globally"
status: proposed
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
