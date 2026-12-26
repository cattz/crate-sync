---
# crate-sync-bg84
title: "Artist aliases (renames, abbreviations)"
status: completed
priority: normal
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-29T00:00:00Z
type: feature
---

## Problem

No alias handling: `OMD` ≠ `Orchestral Manoeuvres In The Dark`, `Cansei De Ser Sexy` ≠ `CSS`,
`Terence Trent D'Arby` ≠ `Sananda Maitreya`, `Santogold` ≠ `Santigold`, `A3` ≠ `Alabama 3`,
`Carter USM` ≠ `Carter The Unstoppable Sex Machine`, `Jackson Five` ≠ `The Jackson 5`.

Found while hand-reviewing 851 Spotify matches for the Vado Permanente playlists (DJ-Permanente bean `DJ-Permanente-z6d6`, `reorg-files/vado-hits/spotify-match-review.csv`). Seed list: `ALIAS` dict in DJ-Permanente `reorg-files/scripts/vado_spotify_specs.py`.

## Work

- [x] DB table `artist_aliases` (Xabier chose DB over a config file), applied in `normalizeArtist` / `artistTokens`;
      CLI `aliases list|add|remove`; seeded with 9
- [ ] Optional (not done): learn aliases from confirmed matches (same Spotify artist id, different tag)
- [ ] Not done: web UI / API for editing (CLI only for now)

## Result (2026-11-29)

Vado good 625 → 634/646; DB corpus fooled 3345 → 3343, nothing lost.
