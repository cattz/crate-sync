---
# crate-sync-af1w
title: Move Lexicon links from archived to running lists
status: todo
type: task
priority: normal
created_at: 2026-12-27T18:41:25Z
updated_at: 2026-12-27T18:41:25Z
---

## Problem

Archiving renames the original Spotify list, and the Lexicon link follows it by
id. On 2026-12-27, 13 `DJP/Archive/…` lists had a `lexicon_playlist_id`; the
running lists that replace them were not in the local DB yet, so had none.

## Work

- [ ] Sync from Spotify so the running lists exist locally
- [ ] Map archived lists to running lists. Several originals can feed one
      running list, so decide which Lexicon playlist survives and what happens
      to the others (ask; nothing deleted)
- [ ] Unlink the archived lists, link the running ones (`lexicon link`)
- [ ] Preview before writing, with tests: a sync replaces the tracks of the
      linked Lexicon playlist

Renames are still going on (DJ-Permanente-efui): do this per finished group or
at the end.
