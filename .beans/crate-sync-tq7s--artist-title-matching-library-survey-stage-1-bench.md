---
# crate-sync-tq7s
title: 'Artist-title matching: library survey + stage-1 bench'
status: completed
type: task
priority: normal
created_at: 2026-11-30T10:24:14Z
updated_at: 2026-11-30T10:36:55Z
---

Survey existing libraries/prior art for 'Artist - Title' matching (rapidfuzz, lb-matching-tools, spotDL, sldl, beets, ListenBrainz mapper) and benchmark them on filename-only input against the bg88 backtest truth (gold+silver). Deliverables: research/match-bench/ (uv, reproducible) and docs/artist-title-matching-libraries.md. No change to src/matching. Stages 2 (tags) and 3 (fingerprint) outlined only.

Plan: ~/.claude/plans/investiga-librerias-existentes-unified-pascal-of-4ab13daa-d784-4968-8213-34037eade23c.md



## Result (2026-11-30)

- Bench: research/match-bench (uv run python bench.py; summary.md deterministic). Write-up: docs/artist-title-matching-libraries.md.
- Identity: production matcher best (AP id 0.965); no library/port beats it.
- Version as compared field: AP 0.711 -> 0.900 (DJ parser vs its no-version ablation). Production accepts 77% of same-song-other-cut files at filename level.
- Pitfalls: WRatio/token_sort on paths useless; token_set_ratio on artists = 100 on subsets (folder 'Music').
- Caveat: DJ parser iterated on errors (partly test half) -> optimistic vs untuned ports; ablation shares the bias.
- Follow-ups: crate-sync-9vp2 (version-aware title scoring), crate-sync-qe26 (path reader _/- names). Stages 2 (tags) and 3 (fingerprint) outlined in the doc.
