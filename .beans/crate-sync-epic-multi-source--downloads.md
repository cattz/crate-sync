---
# crate-sync-epic-multi-source
title: "Multi-source download pipeline: local libraries + slskd webhook"
status: completed
type: epic
priority: high
created_at: 2026-04-02T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Purpose

Decouple the download pipeline from slskd and support multiple track sources
with configurable priority. Enables searching local music libraries before
falling back to Soulseek, and integrates slskd webhook for immediate
download notification.

## Source priority chain (configurable)

1. Local: Full Lossless LP library
2. Local: Old library
3. Local: slskd downloads folder (already downloaded files)
4. Soulseek network search (via slskd)

Search stops at the first source that returns a good match.

## Key abstractions

- **TrackSource interface**: `isAvailable()` + `search()` + `acquire()` +
  `checkAcquisition()` + `cancelAcquisition()`, with `synchronous` and
  `acquireTimeoutMs` properties distinguishing on-disk from network sources
- **SourceCandidate**: source-agnostic file candidate with quality info,
  optional pre-ranked score, and opaque `meta`
- **AcquisitionService**: source-agnostic search/filter/rank + local
  validate-and-place
- **Source registry**: builds available sources from config; reconstructs
  candidates from persisted download rows

## Outcome (all phases done)

- **Phase 1** (2026-04, commit 1deff43 + ms01): TrackSource/SourceCandidate,
  LocalFilesystemSource, AcquisitionService, Settings UI —
  and `SoulseekSource` (ms01), a thin adapter over the battle-tested
  `DownloadService.searchAndRank`/transfer machinery.
- **Phase 2** (2026-04, e7d1151): slskd webhook + SignalR hub events.
- **Phase 3** (d36e4e9 + ms02/ms04): search handler is one config-driven
  priority loop over all sources (ms02); download handler + scanner drive
  acquisitions purely through TrackSource (ms04).
- **Phase 4** (ms03/ms04): `source_id`/`source_key`/`source_meta` on
  downloads; legacy `slskd_username`/`slskd_filename`/`soulseek_path`
  dropped (migrations 0019/0020); rejection contexts unified into
  `source_acquisition`.

Matching behavior verified unchanged (`matcher:eval` delta zero; see
docs/matching-changelog.md 2026-08-03 entry).

## Children

- crate-sync-ms01 — SoulseekSource TrackSource adapter (done)
- crate-sync-ms02 — unified search priority loop (done)
- crate-sync-ms03 — source_meta schema migration + rejection context (done)
- crate-sync-ms04 — source-agnostic download handler/scanner + column drop (done)

## Follow-ups (out of scope, not blocking)

- A future async source needs a validation hook: `verifyDownload` is shared
  policy but takes an slskd-shaped file descriptor.
- Web UI still consumes API-derived legacy field names
  (`slskdUsername`/`slskdFilename`/`soulseekPath` from `source_meta`);
  migrate the frontend types when convenient.

## slskd upstream requests

1. Document $SLSKD_SCRIPT_DATA JSON schema for DownloadFileComplete
2. Upvote issue #1584 (per-download destination path)
3. Request native HTTP webhook support
