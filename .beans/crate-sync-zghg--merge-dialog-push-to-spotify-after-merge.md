---
# crate-sync-zghg
title: 'Merge dialog: push to Spotify after merge'
status: completed
type: feature
priority: normal
created_at: 2026-12-04T12:14:21Z
updated_at: 2026-12-04T15:32:43Z
---

Add a 'Push to Spotify' checkbox next to 'Delete source playlists' in the web merge dialog, like the CLI's --push. A merge only changes the local DB; without the push the merged playlist never shows up on Spotify, which looked like a failed merge (2026-12-04). The push never passes confirmed=true: when it needs confirmation the dialog says so inline and the user pushes from the playlist page.
