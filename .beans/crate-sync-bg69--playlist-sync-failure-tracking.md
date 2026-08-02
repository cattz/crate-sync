---
# crate-sync-bg69
title: "No way to tell a stale playlist sync from a failed one"
status: proposed
type: task
priority: low
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Problem

`mise run health:check` flags Spotify-linked playlists whose `lastSynced`
(`src/db/schema.ts:42`) is null or more than 7 days old — as of 2026-08-03,
6 of 816 (ranging 24 to 126 days stale). That's the only signal available:
`playlists` has no failure/error column at all, and
`syncPlaylistsFromApi`/`syncPlaylistTracksFromApi`
(`src/services/playlist-service.ts`) only ever advance `lastSynced` on
success — a playlist that errors every sync attempt looks identical to one
that's simply inactive/abandoned by the user.

This makes the health-check signal a pure staleness heuristic, not a
diagnosis: it can't tell "sync is silently broken for this playlist" apart
from "user hasn't touched this playlist in months, nothing wrong."

## Fix direction

Add a per-playlist sync-failure column (e.g. `lastSyncError` / `lastSyncErrorAt`)
set by `syncPlaylistsFromApi`/`syncPlaylistTracksFromApi` on a caught error
and cleared on the next success, so staleness can be split into "known
failing" vs. "just old" in both the health check and (eventually) the
Playlists page UI.

## Key files

- `src/db/schema.ts` — `playlists` table
- `src/services/playlist-service.ts` — `syncPlaylistsFromApi`,
  `syncPlaylistTracksFromApi`
- `scripts/health-check.ts` — "Playlist sync staleness" section already
  notes this limitation inline
