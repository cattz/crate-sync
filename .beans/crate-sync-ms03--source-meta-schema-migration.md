---
# crate-sync-ms03
title: "Schema: source_meta column + unified rejection context"
status: completed
type: task
priority: high
parent: crate-sync-epic-multi-source
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Goal

The epic's Phase 4 schema half: persist source-specific acquisition
metadata generically and collapse the split rejection namespaces.

## What changed

- `downloads.source_meta` (JSON) — everything a source needs to
  track/resume an acquisition (Soulseek: username/filename/size/bitRate).
  Both writers (download handler, local placement in the search handler)
  now dual-write it alongside the legacy `slskd_username`/`slskd_filename`
  columns; readers switch over and the legacy columns drop in ms04.
- Migration 0019 backfills `source_meta` from the slskd columns and fills
  any missing `source_id`/`source_key` (live DB check: all 731 slskd rows
  already had them, 0 needed).
- Rejection contexts unified: `soulseek_download` merged into
  `source_acquisition` (migration uses UPDATE OR IGNORE + DELETE to survive
  (track_id, context, file_key) unique-index collisions — live DB check
  found 0). File keys are namespaced per source ("alice:@@share\..." vs
  "local:lossless:/path"), so sources can't see each other's rejections.
  All readers/writers updated (candidate-rotation, transfer-event,
  download-service, review-service); the schema enum is now single-valued.
- New `src/db/__tests__/migration-0019.test.ts` applies real migration
  files to a pre-0019 DB seeded with legacy rows: backfill, preserved
  source_id/source_key, untouched local rows, context migration, and the
  collision case.

Migration applies automatically on next server restart (client.ts runs
pending migrations on connect).

## Status

Done — full suite 776 green.
