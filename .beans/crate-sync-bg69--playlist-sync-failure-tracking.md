---
# crate-sync-bg69
title: "No way to tell a stale playlist sync from a failed one"
status: completed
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

## Fix — DONE 2026-08-03

- New `playlists.lastSyncError` / `lastSyncErrorAt` columns
  (`src/db/schema.ts`, migration `0018_amused_rawhide_kid.sql`).
- New `PlaylistService.recordSyncResult(playlistId, error | null)` — sets
  both fields on failure, clears both on success.
- Wired into all three real sync-attempt call sites (the actual Spotify API
  fetch + `syncPlaylistTracksFromApi` pairing, since that's where sync
  actually happens — not inside the DB-only service methods themselves):
  - `POST /api/playlists/sync` (`src/api/routes/playlists.ts`) — this one
    had a **bare `catch {}` that silently swallowed every per-playlist sync
    error** with no log, no persisted state, nothing. This was the primary
    real-world gap.
  - `crate-sync db sync` CLI (`src/commands/db.ts`) — already logged to
    console, now also persists.
  - `handleSpotifySync` job handler (`src/jobs/handlers/spotify-sync.ts`) —
    records then re-throws, so existing job failure/retry semantics are
    unchanged.
- `scripts/health-check.ts`'s "Playlist sync staleness" section now splits
  stale playlists into `CRITICAL` (stale AND has a recorded error — sync is
  actively broken) vs `WARN` (stale, no error — likely just inactive).
  Snapshot/delta tracking gained a `playlistsFailing` counter alongside the
  existing `playlistsStale`.
- Playlists page UI surfacing is still open (bean explicitly scoped that as
  "(eventually)") — not attempted here.

## Tests

`src/services/__tests__/playlist-service.test.ts` — `recordSyncResult` sets
both fields on failure, clears both on success.
