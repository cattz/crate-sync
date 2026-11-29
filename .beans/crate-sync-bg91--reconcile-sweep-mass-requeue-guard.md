---
# crate-sync-bg91
title: "Reconcile sweep: refuse mass requeues, keep the old file path"
status: todo
type: bug
priority: high
created_at: 2026-11-29T00:00:00Z
updated_at: 2026-11-29T00:00:00Z
---

## Problem

On 2026-11-27 13:41 the hourly library-wide sweep
(`reconcilePlaylistDownloads` in `src/services/match-health.ts`, called from
`src/jobs/handlers/wishlist-run.ts`) flipped 2,051 `done` downloads back to
`wishlisted` in one run. The next wishlist run queued 2,046 searches.

All of them belonged to one playlist ("Fruittuin van west"): its folder under
`~/Music/Lexicon/Incoming/` had lost its files at some point between 8 Aug and
27 Nov (cause unknown), and the app had no confirmed Lexicon match for those
tracks, although Lexicon still listed 2,044 of them. The playlist was removed
the same evening, which is the only reason the re-download stopped.

Two defects:

- **No ceiling.** Any mass disappearance of files (deleted folder, unmounted
  volume, a moved download root as in bg78) requeues everything at once.
- **Evidence erased.** The requeue sets `filePath: null`, so afterwards there
  is no record of where the files were. The diagnosis here relied on a triage
  export another session happened to write.

## Work

- [ ] Cap the sweep: when one run would requeue more than a threshold (absolute
      and/or share of `done` rows), requeue nothing, log a warning and surface
      it in `health:check` / the UI for a manual decision.
- [ ] Treat a missing download root or missing playlist folder as "storage
      unavailable", not as N lost files.
- [ ] Keep the previous path on requeue (leave `filePath`, or copy it into the
      error text / a new column).
- [ ] Before requeueing, check whether Lexicon lists the track under an
      unconfirmed match; those want a match review, not a new download.
- [ ] Tests first (destructive operation): happy path, all files gone, root
      unmounted, threshold boundary, path preserved.

## Evidence

- Log: `Reconciled playlist downloads {"playlistId":"all","requeued":2051,"awaitingImport":1258}` at 2026-11-27T12:41:32Z.
- `~/Backups/crate-sync/requeue-triage-20261127.csv` (2,046 rows: 1,740 strong
  Lexicon matches, 2,011 files missing).
