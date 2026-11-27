---
# crate-sync-bg83
title: "Try swapped artist/title when both score low"
status: todo
priority: normal
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
type: feature
---

## Problem

Badly tagged files invert the fields: `Charmless man | Blur`, `supersonic | Oasis`,
`I know it's over | The Smiths`, `Under the bridge | Red Hot Chili Peppers`,
`Sometimes Always | Jesus & Mary Chain`. The matcher never tries the swap.

Found while hand-reviewing 851 Spotify matches for the Vado Permanente playlists (DJ-Permanente bean `DJ-Permanente-z6d6`, `reorg-files/vado-hits/spotify-match-review.csv`). 8 rows in that set alone.

## Work

- [ ] In `fuzzy.ts`, when title and artist both fail, score the swapped pair as a fallback
      (`titleFallback: "swapped"`), only accept when BOTH sides then match strongly
- [ ] Measure with `mise run matcher:eval` (false positives must not rise)
