---
# crate-sync-bg55
title: Pipeline cleanups (dead batch path, row dedup, scanner guards)
status: todo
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
