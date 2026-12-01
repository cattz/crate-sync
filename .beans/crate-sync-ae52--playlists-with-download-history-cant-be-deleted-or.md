---
# crate-sync-ae52
title: Playlists with download history can't be deleted or merged away
status: todo
type: bug
priority: normal
created_at: 2026-12-01T21:48:17Z
updated_at: 2026-12-01T21:48:17Z
---

Found in v5af (2026-12-01). downloads.playlist_id and sync_log.playlist_id reference playlists with no ON DELETE action and SQLite enforces foreign keys, so removePlaylist (UI delete, CLI delete, merge with deleteSources) throws 'FOREIGN KEY constraint failed' for any playlist that has a downloads row: 129 of 831 playlists on the live DB. Before v5af this also wiped the playlist's track list first (no transaction); since v5af the delete rolls back cleanly but still fails, and the API route doesn't catch it (500).

Needs a decision: what happens to a deleted playlist's downloads rows? Options: set playlist_id NULL (keeps file history; non-done rows would then keep being searched as playlist-less, so probably delete wishlisted/failed/pending and detach only done); or delete them all. sync_log rows likely just deleted. Then surface the error inline in the UI if a delete still fails.
