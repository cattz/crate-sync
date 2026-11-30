---
# crate-sync-e5pl
title: Duplicate wishlist/shelved rows for playlist-less tracks
status: completed
type: bug
created_at: 2026-11-30T22:11:19Z
updated_at: 2026-11-30T22:11:19Z
---

Rows with no playlist (liked songs no longer in any playlist) piled up one per search cycle: findReusableDownloadRow, the confirmed-match cleanup in search and the download convergence compared playlist_id with eq(), and NULL = NULL never matches. Live DB: 291 non-done rows for 19 tracks (Mop Mop 'Spaceship: Earth' 142, Maxwell JS 128).

Fix: samePlaylist() uses IS NULL when there is no playlist. Cleanup on the live DB: 272 surplus rows deleted, newest kept per track (backup data/crate-sync.pre-nullpl-dedup.db). Wishlisted now 14 rows / 14 tracks; failed 111 / 102 (the rest are one per playlist).

Tests: search-dedup (findReusableDownloadRow) and handler-details (download convergence, search confirmed-match cleanup), each checked to fail with the old `eq` comparison.
