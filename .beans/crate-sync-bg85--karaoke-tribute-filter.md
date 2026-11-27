---
# crate-sync-bg85
title: "Reject karaoke / tribute / soundalike candidates"
status: todo
priority: normal
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
type: bug
---

## Problem

Spotify search returns soundalikes that score high on title+artist:
`Karaoke - Elvis Vs. Jxl | Karaoke - A Little Less Conversation`, `AVID All Stars | Take Your Mama Out
(In The Style Of Scissor Sisters)`, `Heavy Cru | Charmless Man (Originally Performed By Blur)`,
`Various Artists, The 80's All Stars | Bette Davis Eyes`.

Found while hand-reviewing 851 Spotify matches for the Vado Permanente playlists (DJ-Permanente bean `DJ-Permanente-z6d6`, `reorg-files/vado-hits/spotify-match-review.csv`).

## Work

- [ ] Candidate filter (or heavy penalty) for `karaoke|in the style of|originally performed|made famous|tribute|all stars`
      in artist/title/album, unless the source itself contains the word
- [ ] Add the four examples as `false_positive` labels (see bg87)
