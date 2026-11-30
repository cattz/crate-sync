---
# crate-sync-4zls
title: Minimum match score before downloading
status: todo
type: feature
priority: normal
created_at: 2026-11-30T10:48:34Z
updated_at: 2026-11-30T10:48:34Z
---

From 9vp2 backtest (snapshot 20261127, gold+silver): production downloads every match >= 0.3 in rank order, with no minimum score. Strategy min-score-0.65 (rankSearchFiles minScore option):
- history episodes: holdout wrong downloads 184 -> 36 (-80%), solved 287 -> 279/291; tune 455 -> 56, solved 590 -> 568/601.
- full search responses: holdout 17 -> 11, solved 15/16 unchanged; tune 34 -> 13 but solved 29 -> 22/32 (small n, the cost to check).
Score cliff sits between 0.6 and 0.65 (sweep in the 9vp2 bean). Before shipping: list the good files lost (likely artist-unknown album rips), decide what a track with nothing above the gate does (stay wishlisted / review), and check against the duration gate (combined?).
