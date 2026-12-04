---
# crate-sync-ae52
title: Playlists with download history can't be deleted or merged away
status: completed
type: bug
priority: normal
created_at: 2026-12-01T21:48:17Z
updated_at: 2026-12-04T16:10:00Z
---

Found in v5af (2026-12-01). downloads.playlist_id and sync_log.playlist_id reference playlists with no ON DELETE action and SQLite enforces foreign keys, so removePlaylist (UI delete, CLI delete, merge with deleteSources) throws 'FOREIGN KEY constraint failed' for any playlist that has a downloads row: 129 of 831 playlists on the live DB. Before v5af this also wiped the playlist's track list first (no transaction); since v5af the delete rolls back cleanly but still fails, and the API route doesn't catch it (500).

Needs a decision: what happens to a deleted playlist's downloads rows? Options: set playlist_id NULL (keeps file history; non-done rows would then keep being searched as playlist-less, so probably delete wishlisted/failed/pending and detach only done); or delete them all. sync_log rows likely just deleted. Then surface the error inline in the UI if a delete still fails.

## Resolution 2026-12-04

The FK failure itself was fixed in parallel by iis4 (2638db6): unacquired downloads are dropped (or move to a merge target), done/in-flight downloads and sync_log rows are detached. Decisions from the user on top of that:

- "Only if the downloads are not in other playlist": an unacquired download (pending, failed, wishlisted) is dropped only when no other playlist wants the track. Otherwise it moves, with its queued/failed search and download jobs, to the merge target or the first other playlist (by name) that has the track, unless that playlist already has a downloads row for it. Merges now also carry the jobs along (iis4 deleted them, leaving moved rows without their queued search).
- "Should also handle Spotify playlist deletions": the full playlist sync (API `POST /playlists/sync`, CLI `db sync`) treats a linked playlist missing from `/me/playlists` as deleted on Spotify. A Spotify playlist's local copy is removed with removePlaylist; a `source: local` playlist that was pushed only loses spotifyId/snapshotId. Nothing is removed when more than 10% (MAX_DELETED_SHARE) of linked playlists are missing, or when the sync was interrupted by a shutdown. Results are listed in the CLI output and under the web "Synced:" line.
- Live check (read-only, 2026-12-04): Spotify returns 816 playlists; 17 of the 827 linked local playlists are missing, none `source: local` (largest: `PXD/Mixtape/Juan`, 1728 tracks). They go on the next full sync.

Tests: 4 for the heir rule (3 fail on the old code), 6 for Spotify deletions (each guard checked by removing it). Not done: the API delete route still returns 500 if a delete fails for another reason.
