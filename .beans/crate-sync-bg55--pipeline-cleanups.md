---
# crate-sync-bg55
title: Pipeline cleanups (dead batch path, row dedup, scanner guards)
status: completed
type: task
priority: low
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul

## Scope

Grab-bag of smaller defects found in the 2026-07-07 architecture review. Each is small; commit separately or as one cleanup pass after the recall/speed beans land.

1. **Delete the dead `downloadBatch` path.** `downloadBatch` / `searchAndRankBatch` (download-service.ts:339-455) have no production callers — CLI and API both enqueue jobs. The path also contains a real bug (batch keyed by query string: "Song (Radio Edit)" and "Song (Extended Mix)" clean to the same query and silently overwrite each other, download-service.ts:343-349). Salvage the candidate-fallback loop (`downloadFromSearchResults`) for bg51 if useful, then remove. Update ARCHITECTURE.md §3 which still describes batch search.
2. **Dedupe downloads rows.** `download.ts:79-93` inserts a new row per attempt with no check for an existing active/failed row for the same track+playlist; retry cycles accumulate junk rows and skew the UI. Upsert or supersede prior rows.
3. **`findDownloadedFile` cross-track guard.** The recursive basename fallback (download-service.ts:872-887) can grab a same-named file belonging to a different pending download, validate it against the wrong track, and move it — starving the other download into timeout. Constrain the fallback to the expected destination folder, or verify size against the transfer before claiming a file.
4. **Deferral busy-loop.** When the per-user limit defers a download job it's requeued immediately and re-claimed on the next 1s poll, spinning until a slot frees while *lowering* its priority each time (download.ts:59-76). Add a `notBeforeAt` delay (e.g. 30s) instead, and don't decay priority.

## Tests (required for items 2 and 3 — DB state / file moves)

- No duplicate active downloads rows after retry cycles.
- Scanner never moves a file whose size mismatches the expected transfer.
- Deferred job not re-claimed before its delay elapses.

## Outcome (2026-07-07)

All four items implemented in one pass:
1. Dead batch path removed (download-service, soulseek-service batch
   methods, DownloadItem, ensurePlaylistFolder + their tests);
   ARCHITECTURE.md §3 updated.
2. handleDownload reuses/absorbs existing non-done rows per
   track+playlist and deletes surplus duplicates (also fixes stale
   wishlisted rows re-searching downloaded tracks).
3. findDownloadedFile takes {playlistName, expectedSize}: playlist-folder
   strategy first, recursive scan disabled when playlist context given,
   exact-size filter. All four callers pass context.
4. jobs.run_after column (migration 0014) + claim filter; per-user
   deferral sets runAfter=+30s, no priority decay. Fixes the broken
   runAfter references in api/routes/jobs.ts.
Field note: incident on 2026-07-07 showed ×7 duplicate done rows, 40
flac+mp3 file twins, and 180 duplicate queued search jobs — cleaned
manually; this bean prevents regrowth. Suite at 553 passing.

Follow-up (2026-07-08): two remaining leak paths closed. (a) wishlist-run
now skips + deletes wishlisted rows whose track+playlist already has a
done row (stale entries were re-searching/re-downloading owned tracks —
the actual ×7 driver). (b) the Retry endpoint no longer sets the dead-end
'pending' status (nothing ever processed it; 475 orphans had accumulated)
— rows stay wishlisted and are absorbed by the download handler. Live DB
cleaned: 386 stale + 92 duplicate pending deleted, 130 stranded pending
converted back to wishlisted and re-queued. Suite at 556 passing.
