---
# crate-sync-2fnb
title: Store Spotify's added date in playlist_tracks
status: todo
type: bug
priority: high
created_at: 2026-12-27T18:41:25Z
updated_at: 2026-12-27T18:41:25Z
---

## Problem

`playlist_tracks.added_at` is not the date a song was added on Spotify.
`getPlaylistTracks` (`src/services/spotify-api-client.ts`) receives `added_at`
from the API and drops it; `upsertJunction` then stores `Date.now()`, and
`setTracks` stores null unless a caller passes a value. In the live DB
(2026-12-27) the values cluster on a few sync times.

The yearly freeze agreed in crate-sync-cc2p needs the real date.
`firstTrackAddedAt` in the playlists API is built on the same column.

## Work

- [ ] Carry `added_at` from the API through to `playlist_tracks`
- [ ] Update it on existing rows too: the upsert conflict branch only sets
      `position`; check whether unchanged playlists are skipped by sync
- [ ] Backfill existing rows from Spotify (paced, dry run first)
- [ ] Tests: new row, existing row, missing date, local file

## Note

A song merged into a running list gets the merge date on Spotify, not the day
it was first added. Harmless for 2026 (the archived originals cover it), but
merges done in 2027 would count as 2027 additions.
