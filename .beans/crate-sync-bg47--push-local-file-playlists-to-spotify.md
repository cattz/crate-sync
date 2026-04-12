---
# crate-sync-bg47
title: Allow pushing local/file playlists to Spotify
status: todo
type: task
priority: normal
created_at: 2026-04-12T00:00:00Z
updated_at: 2026-04-12T00:00:00Z
---

## Problem

Local and file-imported playlists have no `spotifyId`, so "Push to Spotify" is blocked. There's no way to create a new Spotify playlist from a local/imported one.

## Behaviour

- If a playlist has no `spotifyId`, push should **create** a new Spotify playlist and link it (set `spotifyId` on the local row).
- Tracks need Spotify URIs to be added. Tracks without a URI should be searched on Spotify first (by title+artist) and matched.
- After creation, subsequent pushes update the existing Spotify playlist as usual.

## Considerations

- What to do with tracks that can't be found on Spotify — skip them and report, or fail the push?
- Should the Spotify search for matching tracks be automatic or require review?
- The playlist name in Spotify should match the local name (sanitised if needed — Spotify doesn't allow `/` in names).

## Key files

- `src/services/spotify-push.ts` — push logic, currently requires `spotifyId`
- `src/services/spotify-api-client.ts` — Spotify API, needs a `createPlaylist` method
- `src/commands/playlists.ts` — push CLI command
- `web/src/pages/PlaylistDetail.tsx` — push button (currently hidden/disabled without spotifyId?)
