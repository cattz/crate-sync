---
# crate-sync-bg86
title: "Mojibake tags (U+FFFD) never match"
status: todo
priority: normal
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
type: bug
---

## Problem

Old tags decoded with the wrong charset arrive with replacement chars: `Cl� | O Sopro do Cora��o`,
`R�yksopp | Poor Leno`, `Isol�e`, `Jos� Mar�a Granados`. `normalizeBase` drops non-word chars,
so `Cl�` → `cl` vs `Clã` → `cla`.

Found while hand-reviewing 851 Spotify matches for the Vado Permanente playlists (DJ-Permanente bean `DJ-Permanente-z6d6`, `reorg-files/vado-hits/spotify-match-review.csv`).

## Work

- [ ] Try re-decoding (latin-1 ↔ utf-8) first; if `\uFFFD` remains, treat it as a one-char wildcard in
      edit distance instead of deleting it
