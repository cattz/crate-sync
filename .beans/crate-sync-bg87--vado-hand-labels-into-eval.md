---
# crate-sync-bg87
title: "Import Vado hand-checked Spotify matches as eval labels"
status: todo
priority: normal
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
type: task
---

## Context

On 2026-11-27, 851 messy legacy tags (2003–2009 sessions, old playlists) were matched to Spotify search
results and the uncertain ones checked by hand. That is a labeled corpus of exactly the cases the
matcher finds hard. Source: DJ-Permanente `reorg-files/vado-hits/` (`spotify-search-results.jsonl`,
`spotify-matched.csv`, `spotify-match-review.csv`) and the `MANUAL_OK` / `MANUAL_REJECT` sets in
`reorg-files/scripts/vado_spotify_specs.py`.

## Work

- [ ] Export as `match_labels` fixtures: ~36 `confirmed_good` (manual OK + alias/swap/placeholder wins),
      ~20 `false_positive` (manual rejects + rejected low-confidence)
- [ ] Run `mise run matcher:eval` to baseline, then use it to validate bg82–bg86
- [ ] Related: bg58 (eval harness), bg80 (rejections into corpus)
- [ ] Follow-up in DJ-Permanente: replace the Python comparator with `FuzzyMatchStrategy` once these land
