---
# crate-sync-bg89
title: "Matcher lessons from the Vado second pass (junk suffixes, glued track numbers, ties)"
status: completed
type: feature
priority: low
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-29T00:00:00Z
---

## Context

Follow-up to bg82–bg87. A second Spotify search pass over 211 unmatched Vado rows
(DJ-Permanente bean `DJ-Permanente-z6d6`, `reorg-files/scripts/vado_spotify_requery.py`)
recovered 43 tracks. What made them match, and what the matcher lacks today:

## Work

- [x] **Junk suffixes in tags**: `Such A Fool-easymp3s`, `Lounger-Uf`, `Modern Woman-Uf`, `.mp3` inside the title
- [x] ~~**Track number glued to artist**~~ (measured: no lost label left in this class; not built): `11 Willy Mason`, `20 Fleeing New York` (strip only when the rest is a
      known artist; `22 20s` must stay as `22-20s`, same care as `stripTrackNumber`)
- [x] **Artist repeated in title** (generalized: any non-placeholder artist field, Lexicon only): `ABBA | ABBA - Chiquita`, `Utah Saints | Utah Saints - Lost Vaguenesses`
- [x] **Tie-break toward the original** (live sorts 0.03 lower; "URI already in playlist" stays a caller concern): `live` is a stripped version descriptor, so with no source duration a live
      cut (Josh Rouse "It's The Nighttime", *Austin City Limits Festival*) ties with the studio one and wins by order.
      Prefer studio/original album when the source doesn't say live; also prefer a URI already in the target playlist
      (stability: avoids removals on re-sync)
- [ ] **Query generation, not just scoring** (not done: search side, separate work): a second search with alternative interpretations (parsed from title,
      swapped) found what scoring the first results could not; see bg82/bg83
- [x] Add the 43 second-pass wins (minus 1667) to the bg87 label import
- [x] ID3v1 truncation (29–30 char titles), found in the remaining losses

## Result (2026-11-29)

Vado good 602 → 625/646, fooled 5 → 5; DB unchanged. Lexicon context only: in all contexts it re-admitted one
post-download false positive.
