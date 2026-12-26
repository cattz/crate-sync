---
# crate-sync-ridy
title: Decide how to use tags in Lexicon
status: todo
type: task
priority: normal
created_at: 2026-12-26T10:23:25Z
updated_at: 2026-12-26T10:23:25Z
blocking:
    - crate-sync-bg74
---

## Goal

Decide what Lexicon tags are for: which categories exist, what each one
means, and who writes it (me by hand, or crate-sync). The result is a short
written convention. No library writes in this bean; bg74 applies the outcome.

## Today (audit dump 2026-12-04, 5,358 tracks, 188 tags)

| Category | Tags | Unused | What is in it |
|---|---|---|---|
| Spotify Playlists | 77 | 25 | Written by crate-sync from playlist name segments: `DJP` (1,886), `ACTIVE-LEXICON` (1,402), but also fragments such as `25`, `Genre`, `Venue` |
| Mood-old | 31 | 7 | Tempo (`MT` 687, `DF` 592, `SL` 219), decades, a few real moods |
| Genre | 27 | 2 | Mostly clean: `Indie` 710, `Electronica` 637, `Pop` 472 |
| Mix | 22 | 17 | Really only years: `2025`, `2026`, `2024` |
| Timing | 18 | 3 | Venues/sets (`QuintoPino`, `Pataghillon`, `VadoPermanente`) mixed with `BANGER`, `Beach`, `Roadtrip` |
| Mood | 7 | 4 | Set names, 8 uses in total |
| Tier | 5 | 2 | 8 uses in total |
| Era | 1 | 0 | `Vado-Era`, 1 use |

## Decide

- [ ] **Purpose**: which questions tags must answer when preparing or playing a set
- [ ] **Categories**: keep, merge or drop each one above. bg74 proposes a new
      Tempo category and moving decades to Era
- [ ] **Venue vs moment**: whether Timing splits into venue/set and time of night
- [ ] **Genre**: is the Genre tag the source of truth, overwriting the genre field?
      If so, what happens to subgenres that only exist in the field
- [ ] **Playlist tags**: does crate-sync keep writing them now that playlists are
      linked by id, and if so which segments
- [ ] **Energy**: is the energy field (set on 5,186 tracks) enough? If so the Mixed
      In Key text in comments (469) and label (189) can go
- [ ] **File tags**: do edits stay in Lexicon's database or also go into the files
- [ ] **Minimum set**: which tags a track needs before it leaves Incoming

## Constraints

- DJP-Smart smartlists reference tags by id: `MT` 78, `DF` 79, `BANGER` 80,
  `Quinto` 117, `Vado` 140, `Pata` 144. Move or rename
  these; don't recreate them.
- `scripts/lexicon-tidy/tag-plan.ts` holds the August draft of per-tag actions.
  Update it to match whatever is decided here.

## Outcome

Write the convention here, then update the bg74 plan (its "Open decisions" are
the Genre, Energy and File tags items above).
