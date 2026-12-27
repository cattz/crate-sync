---
# crate-sync-feuz
title: Stop writing tags to Lexicon
status: todo
type: task
priority: normal
created_at: 2026-12-27T18:41:25Z
updated_at: 2026-12-27T18:41:25Z
---

## Goal

crate-sync writes no tags in Lexicon (agreed in crate-sync-cc2p and
crate-sync-ridy). The copy under `Spotify/` records where a track came from.

Today `syncTags` (`src/services/sync-pipeline.ts`) turns playlist name segments
into tags in the `Spotify Playlists` category. By that logic, syncing a
`DJP/Archive/…` list would tag its tracks `Archive` (read from code, not tried).

## Work

- [ ] Remove tag writing from the sync pipeline, `commands/sync.ts` and the
      `lexicon-tag` job
- [ ] Remove what only served it: `tagFromName`, `lexicon.tagCategory`, UI
- [ ] Tests: a sync leaves every existing track tag untouched
- [ ] Docs

Cleaning up the tags already in Lexicon belongs to crate-sync-bg74.
