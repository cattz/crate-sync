---
# crate-sync-ms02
title: "Search handler: one config-driven source priority loop"
status: completed
type: task
priority: high
parent: crate-sync-epic-multi-source
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Goal

Replace the search handler's hardcoded "local sources first, then
special-cased Soulseek" shape with a single loop over
`config.sources.priority` — the epic's Phase 3 first half. Soulseek now
participates via `SoulseekSource` (ms01); reordering or removing it is pure
config.

## What changed

- `handleSearch` iterates `buildSources(config, { includeSoulseek: true })`:
  per source it checks availability (using the new optional
  `waitForAvailability` — SoulseekSource maps it to `waitForConnection(60s)`,
  preserving the old reconnect wait), searches via the new
  `AcquisitionService.searchSource()`, and applies the 0.3 viability cut.
- Synchronous sources validate+place directly (unchanged logic, extracted to
  `placeSyncMatch`); a failed validation now falls through to the NEXT
  source in priority order (previously it skipped straight to Soulseek).
- Async sources enqueue the same download job payload as before (top-5
  candidates for bg51 rotation) — the download handler is untouched until
  ms04.
- Soulseek-unavailable still fails the job WITHOUT consuming a wishlist
  retry (an outage is not evidence the track is unfindable); wishlist
  bookkeeping preserved verbatim (bg67 row reuse), with per-source
  diagnostics in the error message.
- `AcquisitionService.searchAllSources` refactored to delegate to the new
  public `searchSource`; `rankCandidates` preserves the order of pre-scored
  candidate lists (Soulseek's tie-breaks aren't recoverable from scores).
- `TrackSource` gained `lastSearchInfo` (diagnostics survive empty results)
  and optional `waitForAvailability`.

## Status

Done — all 67 handler-detail tests pass against the unified loop (registry
mock now returns a real SoulseekSource wired to the mocked services); full
suite 771 green.
