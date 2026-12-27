---
# crate-sync-bg74
title: "Lexicon library tidy-up: tags, metadata, Incoming"
status: in-progress
type: chore
priority: medium
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-12-27T00:00:00Z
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

Revised 2026-12-27 to follow the convention decided in **ridy** (Outcome).
Spotify renames, copy-by-folder and the yearly freeze are **cc2p**, not here.

0. **Before any run**: refresh the audit and tag ids against the live
   library (5,673 tracks on 2026-12-26, 5,358 in the dump), and check that
   Lexicon is not set to write changes to the audio files by itself.
1. **Remove tag writing from crate-sync** (`sync-pipeline.ts`, both
   `ensureTag` call sites, the `lexicon.tagCategory` setting and the
   `lexicon_tag` job). Playlist tags stay as crate-sync-side labels only.
   Done in **feuz** (2026-12-27).
2. **Tags** (`tag-plan.ts`):
   - Categories: Genre, Era (decades), Floor (`SL`/`MT`/`DF`), Venue,
     Theme, Proven (`BANGER`), plus a work-marker category for `-TODO` and
     `Relocate`. Retire Mood-old, Timing, Mix, Tier, Mood, Spotify Playlists.
   - Genre: merge `Alternative` into `Indie`, create `Rock`, merge `Blues`,
     rename `Reagge`, delete `Likes`; `Metal` stays.
   - Venue: `QuintoPino`, `Pataghillon`, `VadoPermanente`. Theme: `Beach`,
     `Sunset/Fireplace`, `Roadtrip`, `Rockabilly`, `Raritos`, `Petardo`,
     `Freak`, `Electro Club`, `Jazz Cafe`.
   - Deleted although in use: `EVX/Joyce50s`, `Closer`, `Vado - maybe`,
     `Vado-Era`, the moods, the Mix years, Tier and set-name Mood tags, and
     every Spotify Playlists tag except the two work markers (including
     those created since August, `ACTIVE-LEXICON` among them).
   - Smartlists first: repoint `Vado`, `Pata` and `Quinto` to `In playlist`
     rules before their tags go; drop the `Alternative` rule from
     `MT Indie`, `DF Indie` and `Indie - New stuff`.
   - `tag-plan.ts` needs three new abilities: create a tag, delete a tag
     that is still on tracks (explicitly allowed per tag), edit smartlist
     rules. `Prueba` is already gone (bg94).
3. **Genre field is left alone**: only junk values are cleared. A
   normalisation table maps raw genre → suggested Genre tag, as an aid for
   untagged Incoming tracks and for `Rock` candidates. Nothing writes the
   tag into the field.
4. **Artists**: canonical spelling per variant group (most common, or
   Spotify's where matched), one separator convention, reviewable CSV
   before applying.
5. **Junk fields**: comments, Mixed In Key text in comments and labels
   (checked: it equals the energy and key fields), grouping, composer =
   artist, impossible years. Lexicon's database only; files untouched.
6. **Incoming**: dedupe (keep Library copy / FLAC, quarantine the rest;
   50 of 165 duplicate groups carry different genre tags, so merge tags
   before quarantining), tagging session, then relocate into
   `Library/<year>/<genre>`. A track needs one Genre and one Floor tag
   before it leaves Incoming.
7. **Guardrails and tree**: No Genre tag / No Floor tag / In Incoming >
   30 days smartlists; tag check in the `app-health` skill. Build the
   genre → Floor smartlist branch and rename `Smart/` to `Selected/`.

Decisions formerly open here (genre tag vs field, file tags, MIK values)
are closed in ridy.

## Safety

- Lexicon backup (Settings → Backup) before any write.
- Scripts in `scripts/lexicon-tidy/` are dry-run by default (`--execute`).
- Incoming cleanup quarantines (moves), never deletes.
- `playlists.ts` there is the August draft, superseded by bg94.
