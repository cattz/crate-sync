---
# crate-sync-bg87
title: "Import Vado hand-checked Spotify matches as eval labels"
status: completed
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

- [x] Exported as a standalone fixture `src/matching/__tests__/fixtures/vado-labels.json` (not the DB):
      647 `confirmed_good` (582 auto-accepted and audited, 23 manual, 42 second pass), 26 `false_positive`
      (21 manual rejects, 5 karaoke/tribute soundalikes). Context `lexicon`, expected = Spotify, candidate = raw tag
- [x] `matcher-eval.ts --fixture <file> [--pin]`; vitest invariants cover both fixtures
- [x] Baseline 2026-11-27: good kept 551/647, false positives fooled 8/26 (4 unknown-artist, 3 string, 1 dj-strip).
      Lost good by cause: placeholder artist 60 (bg82), alias/other 26 (bg84), swapped 8 (bg83), junk suffix 2 (bg89)
- [ ] Use it to validate bg82–bg86, bg89 (re-pin after each)
- [ ] Related: bg58 (eval harness), bg80 (rejections into corpus)
- [ ] Follow-up in DJ-Permanente: replace the Python comparator with `FuzzyMatchStrategy` once these land
