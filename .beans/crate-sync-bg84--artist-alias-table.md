---
# crate-sync-bg84
title: "Artist aliases (renames, abbreviations)"
status: todo
priority: normal
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
type: feature
---

## Problem

No alias handling: `OMD` ≠ `Orchestral Manoeuvres In The Dark`, `Cansei De Ser Sexy` ≠ `CSS`,
`Terence Trent D'Arby` ≠ `Sananda Maitreya`, `Santogold` ≠ `Santigold`, `A3` ≠ `Alabama 3`,
`Carter USM` ≠ `Carter The Unstoppable Sex Machine`, `Jackson Five` ≠ `The Jackson 5`.

Found while hand-reviewing 851 Spotify matches for the Vado Permanente playlists (DJ-Permanente bean `DJ-Permanente-z6d6`, `reorg-files/vado-hits/spotify-match-review.csv`). Seed list: `ALIAS` dict in DJ-Permanente `reorg-files/scripts/vado_spotify_specs.py`.

## Work

- [ ] Small editable alias table (config or DB), applied in `normalizeArtist` / `artistTokens`
- [ ] Optional: learn aliases from confirmed matches (same Spotify artist id, different tag)
