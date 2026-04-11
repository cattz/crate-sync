---
# crate-sync-bg46
title: "Tag options: skip playlist name segments, preserve tag case"
status: completed
type: task
priority: normal
created_at: 2026-04-12T00:00:00Z
updated_at: 2026-04-12T00:00:00Z
---

## Problem

When matching/tagging tracks in Lexicon, two annoyances:

1. **Playlist name segments are always tagged.** `syncTags()` splits the playlist name on `/` and tags every segment (e.g. `DJP/Genre/House/130` → tags `DJP`, `Genre`, `House`, `130`). For some workflows, only the manual playlist tags should be applied.

2. **Tag case is forced to lowercase** in the web UI. `Playlists.tsx:414` and `PlaylistDetail.tsx:290` call `.toLowerCase()` on entered tags. The user wants to keep their original capitalisation (e.g. "Deep House" not "deep house").

## Behaviour

### Skip segments
- Per-playlist option (or per-sync option) to disable name-segment tagging
- When enabled, only the playlist's manual `tags` array is applied
- Could be a per-playlist boolean (`tagFromName`) on the playlists table, or a flag on the match-and-tag command

### Preserve case
- Remove `.toLowerCase()` from the tag-input handlers
- Tag comparison/dedup should still be case-insensitive (so "House" and "house" don't both exist), but display preserves original case
- Filter UI should match case-insensitively

## Key files

- `src/services/sync-pipeline.ts:579` — `syncTags()` does the segment split
- `src/db/schema.ts` — playlists table (potential new column `tag_from_name`)
- `web/src/pages/Playlists.tsx:414` — bulk tag editor lowercases
- `web/src/pages/PlaylistDetail.tsx:290` — single-playlist tag editor lowercases
