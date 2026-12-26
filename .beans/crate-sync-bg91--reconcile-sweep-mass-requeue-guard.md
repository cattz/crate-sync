---
# crate-sync-bg91
title: "Reconcile sweep: refuse mass requeues, keep the old file path"
status: completed
type: bug
priority: high
created_at: 2026-11-29T00:00:00Z
updated_at: 2026-12-26T00:00:00Z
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

- [x] Cap the sweep: when one run would requeue more than a threshold (absolute
      and/or share of `done` rows), requeue nothing, log a warning and surface
      it in `health:check` / the UI for a manual decision.
- [x] Treat a missing download root or missing playlist folder as "storage
      unavailable", not as N lost files.
- [x] Keep the previous path on requeue (leave `filePath`, or copy it into the
      error text / a new column).
- [x] Before requeueing, check whether Lexicon lists the track under an
      unconfirmed match; those want a match review, not a new download.
- [x] Tests first (destructive operation): happy path, all files gone, root
      unmounted, threshold boundary, path preserved.

## Evidence

- Log: `Reconciled playlist downloads {"playlistId":"all","requeued":2051,"awaitingImport":1258}` at 2026-11-27T12:41:32Z.
- `~/Backups/crate-sync/requeue-triage-20261127.csv` (2,046 rows: 1,740 strong
  Lexicon matches, 2,011 files missing).

## Fix (2026-12-26)

- Cap of 25 per run (`wishlist.maxRequeuePerSweep`), absolute only. In the
  logs, 148 of 149 library-wide sweeps re-queued 0 and the other was the
  incident. Applies to playlist Re-scan too.
- Missing or empty download root, or missing file folder: held whatever the
  count.
- Lexicon check: pending match on a live track, or same folder + file name in
  Lexicon (pending matches alone would have missed most of the incident).
  Rejected matches don't count.
- `filePath` is kept on re-queue; no migration.
- Holds live in the `wishlist_run` result, shown in `health:check`, on the
  Dashboard and under "Held re-queues" on the Wishlist page. Release is per
  playlist, re-checks first, and refuses if more files went missing than the
  user saw or if the root is unavailable.
- The scheduler also queues the sweep while something is held.
