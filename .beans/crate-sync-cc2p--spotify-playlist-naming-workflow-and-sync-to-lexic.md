---
# crate-sync-cc2p
title: Spotify playlist naming, workflow and sync to Lexicon
status: completed
type: task
priority: normal
created_at: 2026-12-26T11:11:22Z
updated_at: 2026-12-27T18:41:25Z
blocking:
    - crate-sync-ridy
---

## Goal

Decide how Spotify playlists are named, how a track moves from like to list,
which lists crate-sync copies to Lexicon and what the copy carries (tags or
not). Upstream of crate-sync-ridy (Lexicon tags), which takes its playlist
tag, venue and minimum-set answers from here. Decision only; renaming
playlists on Spotify is a separate, tested piece of work.

## Today (crate-sync DB, 2026-12-26; playlist list 2026-12-04)

- Four naming schemes live: `DJP/24/Genre/DF/Indie`, `DJP/25/Genre/MT/Indie`,
  `DJP/26/Indie/DF`, `DJP/26/SL/Indie`. A fifth agreed in April
  (`[Mood]/Try/YY`, dj-permanente `docs/playlist-and-tag-reorg.md`) was never
  applied.
- Stages with a home: `DJP/Liked/…`, `DJP/Inbox/Recom …`, `DJP/Inspiration/…`.
  Occasion lists have none (`DJP/24/Genre/XX/Petardo`, or outside `DJP/`).
- Of 10,586 tracks in DJP working lists, 2,659 (25%) are in two or more.
- Correction 2026-12-27: `playlist_tracks.added_at` holds the sync time, not
  Spotify's added date. Cutting a year from a running list needs crate-sync-2fnb first.

## Agreed so far (2026-12-26)

- Workflow: discover in Spotify (like, then a playlist on second listen; some
  tracks go straight to a playlist), rough lists refined daily in Spotify,
  copied to Lexicon, refined again there when preparing a session. Occasion
  lists (casino, 50s feel-good, 80s tacky dancefloor) are kept alongside.
- A track may be in several lists.
- Year: rough lists are running lists with no year, so the Spotify id and the
  Lexicon link never change. At the end of the year the tracks added that year
  are frozen once into `DJP/Archive/YY/…` (cut by Spotify's added date). Trade-off: the
  running list only grows and needs pruning.
- Naming per stage: inbox `DJP/Liked/YYMM` and `DJP/Inbox/…`; rough
  `DJP/<Genre>/<SL|MT|DF>`; venue `DJP/Venue/<Name>`; gig `DJP/Gig/<YY Name>`;
  archive `DJP/Archive/YY/…`; reference `DJP/Inspiration/…`; lists for random
  events `DJP/Theme/<Name>` (matches `Sets/Themes/` in Lexicon).
- Existing `DJP/24`, `DJP/25`, `DJP/26` lists: merged into the running lists,
  originals kept as that year's archive. Nothing deleted.
- Lexicon copies of Spotify lists are read-only; sets are built as separate
  lists. crate-sync already enforces this: a sync replaces the copy's tracks
  (`setPlaylistTracks`), so edits made there are lost. How preparing from
  both Spotify and Lexicon holds up is open.
- Theme lists: Spotify playlist for now. A Lexicon Theme tag is likely later
  (a tag is faster to add than a playlist entry); decided in ridy.
- One owner per list (to try): Spotify owns rough, Theme, Venue and Gig lists
  and Lexicon holds read-only copies; the set (`Sets/…`) lives only in
  Lexicon, built from the copies and the rest of the library. Additions can
  come from either side, cuts and running order only in the set. No push of
  the final set back to Spotify for now (Lexicon exports to the iPhone app).
- crate-sync writes no tags in Lexicon. The copy under `Spotify/` is the
  record of where a track came from; smartlists use `In playlist` rules
  (tested 2026-12-26, see ridy).
- End-of-year runbook contents: postponed.
- SL = Slow, MT = Mid Tempo, DF = Dancefloor.
- Deliverable: an "End of year ceremonies" runbook (freeze, prune, and
  whatever else is agreed to happen once a year).

## Decide

- [x] Naming scheme per stage
- [x] Year handling
- [x] What happens to the existing `DJP/24`, `DJP/25`, `DJP/26` lists
- [x] Contents of the end-of-year runbook: moved to crate-sync-2j90
- [x] Which lists are copied to Lexicon, and how that is marked
- [x] Whether the Lexicon copy is edited or only read (sets built from it)
- [x] How a set is prepared from both Spotify and Lexicon
- [x] Whether crate-sync seeds tags from a playlist, and how
- [x] Theme lists: Spotify playlist for now

## Outcome

Settled 2026-12-26; the end-of-year runbook moved to crate-sync-2j90. See "Agreed so far".
In short: `DJP/<Genre>/<SL|MT|DF>` running lists without a year,
`DJP/Theme/…`, `DJP/Venue/…`, `DJP/Gig/…`, yearly freeze into
`DJP/Archive/YY/…`; copied to Lexicon by folder with a per-list override;
copies are read-only and live under `Spotify/`; sets live only in Lexicon;
crate-sync writes no tags.

Implementation is separate work, each with tests where it touches Spotify or
Lexicon data: renaming and merging the existing lists, copy-by-folder,
removing tag writing, the yearly freeze.

Beans: renames and merges DJ-Permanente-efui, added date crate-sync-2fnb, Lexicon links
crate-sync-af1w, copy-by-folder crate-sync-uo9p, tag writing crate-sync-feuz, freeze crate-sync-016h.
