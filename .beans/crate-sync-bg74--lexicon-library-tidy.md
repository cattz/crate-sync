---
# crate-sync-bg74
title: "Lexicon library tidy-up: tags, metadata, Incoming"
status: in-progress
type: chore
priority: medium
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-12-04T00:00:00Z
---

## Goal

One-off tidy of the live Lexicon library through its local API. Planned on
2026-08-03 but never applied; re-audited on 2026-12-04 against 5,358 tracks
(raw dump: `data/tmp/lexicon-audit-20261204/`; the August dump is in
`data/lexicon-audit-20260803/`).

Playlists moved out to **bg94** (needs bg93's id links, done).

## Audit (2026-12-04)

| Area | State |
|---|---|
| Incoming | 3,387 tracks (63%) still in `~/Music/Lexicon/Incoming` (1,594 in Aug); 1,815 untagged. Library on DJ-Data: 1,971 tracks, 5 untagged. |
| Genre field | 1,225 distinct values, 1,020 empty, 967 used once, 782 multi-valued, 83 case/punctuation variant groups, junk (`Genre`, `None`, URLs). |
| Genre tags | 27 tags, mostly clean: `Blues` ×2, `Reagge`, unused `Likes`/`Metal`, `BBoy` also in Timing. |
| Artists | 3,141 distinct; 113 variant groups (case, accents, "The", apostrophes); mixed separators (`,` 174, `&` 243, `;` 89, `/` 40); feat in artist 61 / title 98; 75 ALL CAPS; 97 empty. |
| Tags | 188 tags, 85 unused. `Mood-old` mixes tempo (MT/DF/SL ~1,500 uses), decades (~740) and moods. `Spotify Playlists`: 77 tags, mostly name fragments and case duplicates. `Mix`: 17 of 22 unused. |
| Junk fields | Comments: 353 URL/promo, 469 MIK `6A - Energy 5`. Label: 189 `Energy N`. Composer = artist: 209. Grouping rip names (`PMEDIA` ×41). 20 impossible years. |
| Duplicates | 290 artist+title groups (303 extra copies); 169 span Incoming and Library. |

## Plan

1. **Stop crate-sync creating fragment tags first** (`sync-pipeline.ts`,
   both `ensureTag` call sites): drop numeric/structural segments, match
   existing tags ignoring case and `-`/`_`. Separate bean, with tests.
2. **Tags** (`tag-plan.ts`, ids need refreshing against the live library):
   new Tempo category (MT/DF/SL), decades → Era, rest of Mood-old → Mood,
   Spotify Playlists 77 → ~20, merge `Blues`, rename `Reagge`, drop unused.
3. **Genre field follows the Genre tag**: write the tag into the field for
   tagged tracks; for untagged Incoming tracks, a normalisation table maps
   raw genre → suggested Genre tag. Junk values cleared.
4. **Artists**: canonical spelling per variant group (most common, or
   Spotify's where matched), one separator convention, reviewable CSV
   before applying.
5. **Junk fields**: comments, label `Energy N`, grouping, composer = artist,
   impossible years.
6. **Incoming**: dedupe (keep Library copy / FLAC, quarantine the rest),
   tagging session, then relocate into `Library/<year>/<genre>`.
7. **Guardrails**: Untagged / No Genre tag / In Incoming > 30 days
   smartlists; tag/genre check in the `app-health` skill.

Open decisions: genre tag as source of truth; whether edits are written to
file tags; whether MIK comment/label values can go.

## Safety

- Lexicon backup (Settings → Backup) before any write.
- Scripts in `scripts/lexicon-tidy/` are dry-run by default (`--execute`).
- Incoming cleanup quarantines (moves), never deletes.
- `playlists.ts` there is the August draft, superseded by bg94.
