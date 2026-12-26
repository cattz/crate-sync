---
# crate-sync-ms04
title: "Source-agnostic download handler + scanner, drop slskd columns"
status: completed
type: task
priority: high
parent: crate-sync-epic-multi-source
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Goal

Finish the epic: the download handler and scanner speak `TrackSource`
(acquire / checkAcquisition / cancelAcquisition), and the legacy
`slskd_username` / `slskd_filename` / `soulseek_path` columns are gone.

## What changed

- `handleDownload` iterates candidates calling `source.acquire()` —
  `deferred` (per-user limit) tries the next candidate, all-deferred
  requeues with the same 30s delay as before; `acquired` validates
  immediately (still `verifyDownload` — its multi-candidate path parsing,
  tag-contradiction veto and suspect rules are validation policy shared via
  DownloadService, deliberately NOT rewritten); `pending` leaves the row
  for SignalR/webhook/scanner. Payload gains optional `sourceId`
  (default "soulseek" for in-queue legacy jobs).
- `handleDownloadScan` reconstructs each row's candidate
  (`candidateFromDownloadRow`) and dispatches on
  `checkAcquisition`: ready → validate+move, unstable past timeout →
  give-up (bg64), stuck → cooldown-reject + rotate, in_progress past
  `source.acquireTimeoutMs` → timeout. `giveUpAndRotate` cancels via the
  source (`cancelAcquisition`) instead of calling slskd directly.
- Row lookups in the SignalR handler and webhook match on `source_key`
  instead of the two slskd columns; review-service records rejections with
  the row's `sourceKey` directly; orphan-rescue/library-verify/CLI read
  username/filename from `source_meta`.
- Migration 0020 drops the three legacy columns (data already lives in
  `source_meta` since 0019; migration test verifies survival).
- The downloads/track-detail APIs derive `slskdUsername`/`slskdFilename`/
  `soulseekPath` from `source_meta` so the web UI (SignalR progress
  matching, file-path fallback display) needs no changes.

## Known small trade-off

acquire() now initiates the transfer just before the row is written
(previously row-then-initiate), so a transfer that completes within that
~ms window would miss the SignalR row-match and be picked up by the
scanner instead. The already-on-disk case is handled synchronously by
acquire() itself.

## Status

Done — 780 tests green, matcher:eval delta zero (no matching behavior
change).
