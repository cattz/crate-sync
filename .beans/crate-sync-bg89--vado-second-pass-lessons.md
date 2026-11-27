---
# crate-sync-bg89
title: "Matcher lessons from the Vado second pass (junk suffixes, glued track numbers, ties)"
status: todo
type: feature
priority: low
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
---

## Context

Follow-up to bg82–bg87. A second Spotify search pass over 211 unmatched Vado rows
(DJ-Permanente bean `DJ-Permanente-z6d6`, `reorg-files/scripts/vado_spotify_requery.py`)
recovered 43 tracks. What made them match, and what the matcher lacks today:

## Work

- [ ] **Junk suffixes in tags**: `Such A Fool-easymp3s`, `Lounger-Uf`, `Modern Woman-Uf`, `.mp3` inside the title
- [ ] **Track number glued to artist**: `11 Willy Mason`, `20 Fleeing New York` (strip only when the rest is a
      known artist; `22 20s` must stay as `22-20s`, same care as `stripTrackNumber`)
- [ ] **Artist repeated in title**: `ABBA | ABBA - Chiquita`, `Utah Saints | Utah Saints - Lost Vaguenesses`
- [ ] **Tie-break toward the original**: `live` is a stripped version descriptor, so with no source duration a live
      cut (Josh Rouse "It's The Nighttime", *Austin City Limits Festival*) ties with the studio one and wins by order.
      Prefer studio/original album when the source doesn't say live; also prefer a URI already in the target playlist
      (stability: avoids removals on re-sync)
- [ ] **Query generation, not just scoring**: a second search with alternative interpretations (parsed from title,
      swapped) found what scoring the first results could not; see bg82/bg83
- [ ] Add the 43 second-pass wins (minus 1667) to the bg87 label import
