---
# crate-sync-cm6n
title: 'Repair: strict matching, preview first, keep the original'
status: in-progress
type: bug
priority: high
created_at: 2026-12-26T10:18:49Z
updated_at: 2026-12-26T10:18:49Z
---


127 owned playlists hold only local files (15,373 entries, about 6,100 songs). `playlists repair` couldn't be used on them: it matched on title or artist alone, crashed on one failed search (`options` undefined), wrote to Spotify before showing anything, and accepting deleted the original with its unfound tracks.

- [x] Strict match / review / not found rules, messy tags read first
- [x] Preview, create and replace as separate steps (CLI, API, web)
- [x] Search cache, CSV report, `--all-local` preview
- [x] Tests for the destructive paths
- [x] Export of the 127 lists: `data/exports/local-playlists-20261226/`
- [ ] Web dialog checked in the browser after a server restart
- [ ] Preview of all 127 playlists reviewed
