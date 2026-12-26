---
# crate-sync-bg93
title: "Link Lexicon playlists by stored id, not by name"
status: completed
type: bug
priority: high
created_at: 2026-12-04T00:00:00Z
updated_at: 2026-12-04T00:00:00Z
---

## Problem

Pushing a Spotify playlist to Lexicon (`POST /api/playlists/:id/lexicon`,
`crate-sync lexicon create`) looked the target up by exact name, taking the
first match anywhere in the Lexicon tree, then **replaced** its tracks.

- Lexicon has 4 playlists named `Electronica` (Spotify mirror, two
  hand-built sets, a smartlist). Pushing the Spotify `Electronica` overwrote
  whichever came first, possibly a hand-built set.
- Renaming or reorganising a mirrored playlist in Lexicon broke the link;
  the next push created a duplicate at ROOT.
- `getPlaylist` treated only 404 as "missing", but Lexicon answers a
  missing id with `400 PlaylistNotExist` (errorCode 101).

## Change

- `playlists.lexicon_playlist_id` (migration 0023) stores the linked
  Lexicon playlist id. Lexicon playlist ids are AUTOINCREMENT, so a deleted
  id is never reused.
- `resolveLexiconPlaylist` (`src/services/lexicon-playlist-link.ts`):
  1. stored id, if it still exists and is a plain playlist (type 2);
  2. else exact name among plain playlists: one in the top-level `Spotify`
     folder wins, else a single match anywhere; **more than one match
     refuses** (409 / CLI error) and writes nothing;
  3. else create it inside the `Spotify` folder.
  The resolved id is stored. crate-sync writes tracks only, never the
  Lexicon name, so lists can be renamed or moved freely in Lexicon.
- `crate-sync lexicon link` backfills ids for playlists whose name matches
  exactly one Lexicon playlist (dry run by default), and links one playlist
  to a chosen Lexicon id by hand for ambiguous names.

## Backfill (2026-12-04, live DB; backup `data/crate-sync.pre-bg93.db`)

- 41 playlists linked by unique name, plus `DJP/26/Indie/DF` (7c361381)
  → #211 by hand: all 15 of #211's tracks are its matches.
- Left unlinked on purpose:
  - Spotify `Electronica` (da3b6783): shares no track with any of the
    three Lexicon `Electronica` lists, so none is its copy. Pushing is
    refused until bg94 frees the name; the next push then creates it in
    `Spotify/`.
  - The second `DJP/26/Indie/DF` (fb57e81d, a different Spotify playlist,
    0 tracks in common with #211). Pushing it is refused ("taken") until
    one of the two is renamed on Spotify.

## Follow-ups

- bg94: reorganise the Lexicon playlist tree (needs the links in place).
