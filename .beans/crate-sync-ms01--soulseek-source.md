---
# crate-sync-ms01
title: "SoulseekSource: TrackSource adapter for slskd"
status: completed
type: task
priority: high
parent: crate-sync-epic-multi-source
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Goal

Complete the Phase 1 leftover of the multi-source epic: wrap the Soulseek
path in the `TrackSource` interface so `"soulseek"` in
`config.sources.priority` resolves to a real source and the search handler
can become one config-driven priority loop (ms02).

## Design

Thin adapter, not a rewrite — the battle-tested slskd machinery stays:

- `search()` delegates to `DownloadService.searchAndRank` (multi-strategy
  query iteration, rejection/format/bitrate filters, multi-candidate path
  ranking with uploader-quality tie-breaks — bg50/51/52). Candidates carry
  their `score`; a fully-scored list is presumed ranked and consumers must
  preserve its order (the bucketed tie-breaks are not recoverable from the
  scores alone).
- `acquire()` is async: initiates the slskd transfer (playlist-folder
  destination), returns `acquired` if the file is already on disk,
  `deferred` at the per-user limit (MAX_PER_USER=2), else `pending`.
- `checkAcquisition()` ports the scanner's found/stable/stuck logic
  (bg48/64): `ready`/`unstable` from disk, `stuck` via slskd transfer state
  after the remote-queue grace period, else `in_progress`.

Interface changes in `sources/types.ts`: `AcquireResult` /
`AcquisitionCheck` unions, `SearchOptions.strategyIndex`, `AcquireContext`
(playlistName/expectedSize/elapsedMs), `synchronous` + `acquireTimeoutMs`
source properties, optional `score` on `SourceCandidate`.

`buildSources(config, { includeSoulseek })` gates the new source so this
commit is inert — the legacy search handler still special-cases Soulseek
until ms02 flips the flag. `getSourceById()` added for handlers that
reconstruct sources from persisted rows (ms03/ms04).

## Status

Done — 16 new SoulseekSource tests + registry/local-source updates; db and
DownloadService resolve lazily so constructing sources has no side effects.
