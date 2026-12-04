---
# crate-sync-uegv
title: Push rewrites '/' to '-' in Spotify playlist names
status: completed
type: bug
priority: high
created_at: 2026-12-04T11:50:09Z
updated_at: 2026-12-04T11:51:54Z
---

spotify-push.ts sanitizePlaylistName() replaced '/' with '-' on create and in the rename diff, on the belief that Spotify rejects '/'. It doesn't: 373 linked playlists already have '/' in their names, and renaming 6nrtTnvmMWa4rSu2rjjNk0 to 'DJP/__/Venue/Vado/10 SL Pop MERGED' through the API worked (2026-12-04). Effect: new playlists are created with dashes, and pushing any linked playlist whose name has '/' renames it on Spotify to the dashed form. Fix: push the local name unchanged. Introduced in bg47.
