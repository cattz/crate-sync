---
# crate-sync-af1w
title: Move Lexicon links from archived to running lists
status: in-progress
type: task
priority: normal
created_at: 2026-12-27T18:41:25Z
updated_at: 2026-12-27T18:41:25Z
---

## Problem

Archiving renames the original Spotify list, and the Lexicon link follows it by
id. On 2026-12-27, 13 `DJP/Archive/…` lists had a `lexicon_playlist_id`; the
running lists that replace them were not in the local DB yet, so had none.

## Decision (2026-12-27)

No old copy is reused. 8 of the 13 linked copies hold songs their Spotify list
doesn't (54 in all, 21 in `DJP/24/Genre/DF/Electronica`), and refreshing a copy
replaces its tracks. Instead every running list gets a new playlist under
`Spotify/DJP`, and the old copies move to `Spotify/DJP/Archive` with their
tracks and links, still matching the archived Spotify lists.

Trade-off: opening `Spotify` on the Denon also shows the archived tracks; a
genre folder doesn't.

## Work

- [x] Sync from Spotify so the running lists exist locally
- [x] Map archived lists to running lists
- [x] `scripts/lexicon-tidy/running-copies.ts`: preview, backups, checks, tests
- [ ] Run it with `--execute` on the live library
- [ ] Songs without a confirmed Lexicon match are left out: matching the lists
      also starts Soulseek searches, so it is a separate step

Renames are still going on (DJ-Permanente-efui): add newly merged lists to
`RUNNING_LISTS` and run it again; lists already copied are left alone.
