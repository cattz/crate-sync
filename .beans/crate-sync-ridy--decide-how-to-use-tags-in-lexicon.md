---
# crate-sync-ridy
title: Decide how to use tags in Lexicon
status: completed
type: task
priority: normal
created_at: 2026-12-26T10:23:25Z
updated_at: 2026-12-27T14:42:34Z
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

## Agreed so far (2026-12-26)

- Tags answer four questions: what kind of music it is, how hard it hits the
  floor, where or when it fits, whether it is proven. Year, date added, key,
  BPM and source playlist stay out of tags.
- SL = Slow, MT = Mid Tempo, DF = Dancefloor (a floor scale, not BPM: median
  BPM is 122 / 123 / 126). MT + DF on one track is deliberate: such tracks are
  bridges, so the scale allows more than one value.
- Spotify naming, workflow and sync are decided in crate-sync-cc2p.
- Proven is a single mark, not Try/Works/Banger tiers.
- Tags are hard to use on the hardware when improvising, so they reach the
  decks only as smartlists. A tag with no smartlist is not usable live.
- Playlist tags: crate-sync writes no tags at all. Where a track came from
  is its membership of the read-only copy under `Spotify/`, and smartlists
  reach rough material with `In playlist` rules (tested, see below). Both
  `ensureTag` call sites go. The `Spotify Playlists` category is emptied once
  the three smartlists on `Quinto` 117, `Vado` 140 and `Pata` 144 are
  repointed. (An earlier idea, one tag per copied list, was dropped.)
- Playing is on a Denon standalone controller, browsed by drilling down
  folder levels (e.g. `Bangers` shows all bangers, `Bangers/Hip-Hop` narrows).
  The Lexicon playlist tree is therefore the live interface: design the tree
  first (rough lists and selected tracks both), then keep only the tags the
  tree needs. To evaluate before deciding categories.
- Tree, agreed so far: a folder on the Denon shows every track beneath it.
  Drill-down is genre first, then Slow / Mid Tempo / Dancefloor. Rough and
  selected are separate branches of the same shape: `Spotify/` (read-only
  copies) and a branch filled by hand-made tags (`Selected/` as working
  name), next to `Sets/` and `Sessions/`. `Bangers/<genre>` is one agreed
  use; others under evaluation.
- Genre list: the tags are crates, not shop genres, and are not corrected
  against outside sources. A new `Rock` tag for guitar music (first decided
  against, then added: guitars are hard to find when needed). It is added on top of
  existing tags (a track can be `Pop` and `Rock`) and applied by hand; a
  smartlist on the genre field containing "rock" can serve as the candidate
  list (364 tagged and 410 untagged tracks on 4 December). `Alternative` (id 2) merges into
  `Indie` (id 23); the three smartlists that name tag 2 (`MT Indie`,
  `DF Indie`, `Indie - New stuff`) lose that rule. Also: one `Blues`,
  `Reagge` renamed `Reggae`, `Likes` deleted, `Metal` kept (smartlist
  rules). `BBoy`, `Spanish`, `Deep House` and `Nu Disco` stay as they are.
  25 genres.
- Categories: six for judgement, **Genre**, **Era** (decades), **Floor**
  (`SL`, `MT`, `DF`; not "Tempo"), **Venue** (`QuintoPino`, `Pataghillon`,
  `VadoPermanente`), **Theme** (`Beach`, `Sunset/Fireplace`, `Roadtrip`,
  `Rockabilly`, `Raritos`, `Petardo`, `Freak`, `Electro Club`, `Jazz Cafe`,
  new ones such as `Casino`), **Proven** (`BANGER` only). Plus a small
  work-marker category for `-TODO` and `Relocate`, which may still be in use.
  Dropped: Spotify Playlists, Mix (years duplicate date added), Tier, the
  set-name Mood tags, the remaining moods (`Chill`, `Dark`, `Unwind`…, about
  40 uses), `EVX/Joyce50s` (one gig; `Sets/Joyce50` holds it).
- Venue vs moment: Timing splits into Venue and Theme; time of night is
  dropped (`Warmup`, `Peak Hour`, `Intro/Change` unused, `Closer` 3 tracks).
- Spanish Indie is a smartlist on both tags at `Indie/Spanish`; pairings are
  created only where they are reached for.
- Genre field: the Genre tag is the source of truth for crates; the genre
  field is left as the file's own description and is not overwritten (it
  would turn "Trip Hop" into `Jazz` and "Rock" into `Pop`). Subgenres stay in
  the field. Only junk values are cleared (`Genre`, `None`, `Other`, URLs).
  Trade-off: the field stays messy (1,225 distinct values on 4 December).
- Energy: the Mixed In Key text goes from comments and labels. All 601
  comments and 189 labels with "Energy N" equal the energy field, and the key
  in the comment equals the key field (2 differ only as `08A` / `8A`). The
  bean's 469 counts pure `6A - Energy 5` comments; 132 more have rip notes or
  URLs after it. The energy field is kept but not used in smartlists: it
  mixes two scales (`DF` tracks average 6.3 when analysed by Mixed In Key,
  4.5 otherwise). Floor stays the measure.
- File tags: edits stay in Lexicon's database; audio files are not
  rewritten. The custom tags only exist in the database anyway, so regular
  Lexicon backups are part of the routine. Trade-off: files keep old junk
  (Mixed In Key text, promo comments). To check before bg74 runs: Lexicon is
  not set to write changes to files by itself.
- Minimum set: one Genre and one Floor value before a track leaves Incoming;
  everything else optional. Guardrail smartlists: in the Library with no
  Genre, in the Library with no Floor. (On 4 December 1,879 of 1,971 Library
  tracks had a genre and 1,124 a Floor value.)
- Purpose stays open until the workflow is agreed: discovery in Spotify
  (likes, then a playlist), rough playlists copied to Lexicon, refinement in
  both, occasion lists (casino, 50s feel-good, 80s tacky dancefloor).

## Parked ideas for the tree (2026-12-26)

Extra branches or sub-levels; none changes the agreed shape. Not decided.

- **Bridges**: tracks with two genres (370) or two floor values (246).
- **Played** by venue, **Never played**, **Rested** (proven, not played in a
  year): from `Sessions/` (121 tracks) and `Sets/` (664). Play count is set
  on 15 tracks only, so fields cannot answer this. Tracks in 2+ sessions
  (26) are candidates for the proven mark.
- **New**: judged tracks added in the last 90 days (date added field).
- **Decade**: from the decade tags, not the year field (73 of 214 `80s`
  tracks have a 1980s year; the field often holds a reissue date).
- **BPM bands** under electronic genres only.
- Time of night (warm-up, peak, closer): leave out, 3 uses in total.

Lexicon smartlists have `In playlist` / not in playlist and in / not in
playlist folder rules (manual, and operator names in the installed app
1.12.12; `In playlist` matches the exact track, not other versions). Tested
live on 2026-12-26 with one throwaway smartlist, deleted afterwards: "in
playlist folder Sessions" returned exactly the folder's 121 tracks, "in
playlist" exactly a Spotify copy's 15, and both "not in" forms the
complement. Rule shape: field `Playlist`, operators
`PlaylistInSpecificPlaylist[Folder]` / `PlaylistNotInSpecificPlaylist[Folder]`,
value `<path joined by %%>%!#!%<id>` (path without ROOT). Not tested: how
such a smartlist arrives on the Denon. So Played needs no tag, and no
per-Spotify-list tags are needed.

## Genre check (2026-12-26, on the 4 December dump)

Report and per-track CSV: `data/tmp/genre-check-20261226/` (not in git).
Read-only; sources were the genre in the audio files and MusicBrainz at
artist level (MusicBrainz reached only half of the 2,067 tagged tracks).

- Lexicon's genre field matches the file's genre on 96% of tagged tracks.
- File genre vs Genre tag: agrees 46%, near 28%, disagrees 25%.
  MusicBrainz: 66 / 20 / 14.
- The tags behave as crates, not shop genres: `Pop` holds guitar bands
  (56% disagree by file), `Jazz` + `Soul` hold downtempo and trip hop (73%
  of Soul tracks also carry Jazz), `BBoy` and `Spanish` match no genre.
- Sources cannot separate `Indie` from `Alternative`. No source confirms
  `Deep House` on any of its 10 tracks. `Electronica` is used both as "all
  electronic" and as "the rest" (80% of House tracks also carry it).
- Rock has no tag: file genre says rock on 364 tagged tracks (mostly under
  Indie and Pop) and on 410 untagged ones.
- 50 of 165 duplicate groups carry different Genre tags on their copies.

## Decide

- [x] **Purpose**: the four questions above; tags exist to fill the tree played from on the Denon
- [x] **Categories**: keep, merge or drop each one above. bg74 proposes a new
      Tempo category and moving decades to Era
- [x] **Venue vs moment**: whether Timing splits into venue/set and time of night
- [x] **Genre**: is the Genre tag the source of truth, overwriting the genre field?
      If so, what happens to subgenres that only exist in the field
- [x] **Playlist tags**: does crate-sync keep writing them now that playlists are
      linked by id, and if so which segments
- [x] **Energy**: is the energy field (set on 5,186 tracks) enough? If so the Mixed
      In Key text in comments (469) and label (189) can go
- [x] **File tags**: do edits stay in Lexicon's database or also go into the files
- [x] **Minimum set**: which tags a track needs before it leaves Incoming

## Constraints

- DJP-Smart smartlists reference tags by id: `MT` 78, `DF` 79, `BANGER` 80,
  `Quinto` 117, `Vado` 140, `Pata` 144. Move or rename
  these; don't recreate them.
- `scripts/lexicon-tidy/tag-plan.ts` holds the August draft of per-tag actions.
  Update it to match whatever is decided here.

## Outcome

### Convention (2026-12-26)

**What tags are for.** Tags record judgements no field or playlist holds,
and exist to fill the playlist tree played from on the Denon, where tags
themselves cannot be used. A tag that feeds no smartlist is not usable live.

**Who writes what.**
- Hand-made, in Lexicon: every tag below.
- crate-sync: no tags. It mirrors Spotify lists as read-only copies under
  `Spotify/` (see crate-sync-cc2p); membership of a copy is the record of
  where a track came from.
- Fields, not tags: year, date added, key, BPM, energy, genre as the file
  describes it.

**Categories.**

| Category | Answers | Tags | Rule |
|---|---|---|---|
| Genre | what kind | 25 crates, incl. new `Rock` | one or more; crates, not shop genres |
| Era | what kind | decades | optional; a judgement, not the year field |
| Floor | how hard | `SL` Slow, `MT` Mid Tempo, `DF` Dancefloor | one or more; two values mark a bridge |
| Venue | where | `QuintoPino`, `Pataghillon`, `VadoPermanente` | optional |
| Theme | when it fits | `Beach`, `Sunset/Fireplace`, `Casino`… | optional |
| Proven | proven | `BANGER` | a single mark, no tiers |
| (work markers) | – | `-TODO`, `Relocate` | while still in use |

**Minimum.** One Genre and one Floor value before a track leaves Incoming.

**Tree.** A folder shows every track beneath it. Genre first, then Floor.
Rough and selected are separate branches of the same shape: `Spotify/`
(copies) and the smartlist branch filled by tags, next to `Sets/` and
`Sessions/`. Pairings such as `Indie/Spanish` and `Bangers/<genre>` are
smartlists on two tags, created only where reached for. Smartlists can also
use `In playlist` rules (played, never played, rough material).

**Fields.** The genre field is not overwritten; junk values are cleared.
Mixed In Key text goes from comments and labels. Energy is kept but feeds
no smartlist. Edits stay in Lexicon's database, not in the files.

- `Vado - maybe` (11 tracks) and `Vado-Era` (1) are dropped; `VadoPermanente`
  covers the venue (agreed 2026-12-27).

- The smartlist branch is named `Selected/`: today's `Smart/` folder is
  renamed under bg74 (agreed 2026-12-27).

### Still open

- Parked tree ideas above.
- bg74's plan revised 2026-12-27; `tag-plan.ts` changes listed there, not applied.
