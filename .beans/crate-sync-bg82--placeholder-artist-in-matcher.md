---
# crate-sync-bg82
title: "Placeholder artists (Various, VA, Unknown) scored as mismatches in the matcher"
status: completed
priority: normal
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
type: bug
---

## Problem

Placeholder detection exists only in `download-service.ts:154`. In `FuzzyMatchStrategy`
an artist like `Various`, `VA`, `Various Artists`, `(Unknown)`, `Intérprete desconocido`,
`Nuevo intérprete`, `NOW 1995` is compared literally, so a correct candidate
(`Various | 06 - Wham - Wake Me Up…` → `Wham! | Wake Me Up Before You Go-Go`) loses.

Found while hand-reviewing 851 Spotify matches for the Vado Permanente playlists (DJ-Permanente bean `DJ-Permanente-z6d6`, `reorg-files/vado-hits/spotify-match-review.csv`). ~40 rows had this shape (also playlist names in the artist field: `JMFH`, `dj amable`).

## Work

- [x] Placeholder regex moved to `src/matching/tag-candidates.ts` (shared with download-service). Not treated as
      artist-unknown: the parsed reading recovers the wins without widening the unknown-artist false-positive class
- [x] When the artist is a placeholder and the title holds `Artist - Title` (optionally with a track
      number), add that split as an extra source interpretation (reuse `stripTrackNumber`)
- [ ] Related: bg81 (folder named `Various` passing the artist gate)

## Result (2026-11-27)

Vado eval: good kept 551 → 596/647, fooled 8 → 8. DB corpus unchanged. Left out: playlist names as
artist (`JMFH`, `dj amable`) are user-specific, not placeholders; a parsed reading for "artist not
found in the title's first part" would cover them but needs its own eval.
