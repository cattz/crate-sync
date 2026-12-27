---
# crate-sync-feuz
title: Stop writing tags to Lexicon
status: completed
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

- [x] Remove tag writing from the sync pipeline, `commands/sync.ts` and the
      `lexicon-tag` job
- [x] Remove what only served it: `tagFromName`, `lexicon.tagCategory`, UI
- [x] Tests: a sync leaves every existing track tag untouched
- [x] Docs

Cleaning up the tags already in Lexicon belongs to crate-sync-bg74.

## Result (2026-12-27)

- Wider than described: matching alone wrote tags (playlist and single track,
  also on repeat matches), including on other files with the same name. The
  `Archive` risk is confirmed against a fake Lexicon, not the live one.
- Removed: `syncTags`, `tagTrackFromPlaylists`, the `lexicon_tag` job, all tag
  methods in `LexiconService`, `lexicon.tagCategory`, `sync --tags`, the "Tag
  from name" checkbox and its API field.
- Kept: playlist labels (`playlists.tags`), and the `tag_from_name` column,
  unused, to avoid a migration.
- `no-lexicon-tags.test.ts` runs the real client against a fake Lexicon and
  fails on any request that is not a read.
- Takes effect once merged and the server is restarted.
