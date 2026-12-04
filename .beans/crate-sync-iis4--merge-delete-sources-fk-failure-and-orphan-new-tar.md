---
# crate-sync-iis4
title: 'Merge: delete-sources FK failure and orphan new target'
status: completed
type: bug
priority: normal
created_at: 2026-12-04T12:14:21Z
updated_at: 2026-12-04T13:44:01Z
---

Found 2026-12-04 while debugging a merge.

1. Merge with deleteSources fails with 'FOREIGN KEY constraint failed' when a source playlist has rows in downloads or sync_log (both reference playlists.id with NO ACTION). deletePlaylistRows() removes jobs and playlist_tracks but not those rows. Since v5af the transaction rolls back, so nothing is half-merged, but the merge can't complete. Same for plain playlist delete. Example: 'Vado Permanente - Everything' has 837 downloads rows. Decide: null out playlist_id on downloads/sync_log, or refuse with a clear message.

2. POST /api/playlists/merge with targetId 'new' creates the target (createLocalPlaylist) before and outside the merge transaction. If the merge then fails, an empty local playlist is left behind. Create it inside the same transaction.

Also: CLI 'playlists merge --push' skips when the target has no spotifyId, though push can create playlists since bg47.

## Resolution 2026-12-04

- deletePlaylistRows: not-acquired downloads (pending/failed/wishlisted) move to the merge target unless it already has a row for the track, else are deleted (plain delete: deleted, since playlist-less wishlisted rows keep retrying); done and in-flight downloads and sync_log rows get playlist_id NULL.
- mergeIntoNewPlaylist creates the target inside the merge transaction; the API "new" path uses it.
- CLI merge --push no longer skips targets without a Spotify ID; reports requiresConfirmation instead of "pushed".
- Tests: playlist-service (delete/merge cases, atomicity via a forced-failure trigger), new src/api/__tests__/playlists-merge-api.test.ts.
- Not fixed: CLI `playlists push` has no confirm path and prints removal counts for a push that required confirmation (not pushed).
