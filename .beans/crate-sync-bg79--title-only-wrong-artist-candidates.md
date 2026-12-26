---
# crate-sync-bg79
title: "Title-only search fallback queues same-titled songs by other artists"
status: completed
type: bug
priority: high
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
---

## Problem

`generateSearchQueries` (`src/search/query-builder.ts`) falls back to a
`title-only` query when `full` returns nothing. In the hour after bg78's fix,
`title-only` supplied 103 of 147 successful candidate sets (`full`: 39). Most
downloads that reached validation were then rejected as
`Tag contradiction: file tags name a different artist`, for example:

| Expected (Spotify) | Downloaded |
|---|---|
| SAARLOOS – Changes | David Bowie – Changes (Hunky Dory) |
| Million Miles – Honey | Coelho, Ran – Honey |
| Michelle David & The True-tones – Nobody | Myth Syzer – Nobody |
| The Von Trapps – Whisper | Ezra – Whisper |
| Tyson James – WhiteBoy | Haystak – Big Ass Whiteboy |
| Emil Landman – Need To Feel Loved | Reflekt feat. Delline Bass – Need to Feel Loved |

Every miss costs a full transfer and a rotation cycle. 8031 tag-contradiction
rejections exist across 369 tracks (~22 per track) since 2026-08-02.

The artist is usually right there in the remote path
(`…\David Bowie - 1971 - Hunky Dory\01 - Changes.flac`), so `rankResults`
should be able to veto these before downloading.

## Work

- [x] `mise run matcher:eval` before (needs bg80 so the corpus covers this).
- [x] In `rankResults` for `title-only` results: derive the artist from the
      path (folder segments, `Artist - Title` filename) and veto/penalise
      candidates whose path-artist contradicts the expected artist, the way
      validation does with tags. Keep "unknown artist" candidates (path has
      no artist) eligible, but rank them below any artist-confirmed candidate.
- [x] Tests: wrong-artist path vetoed, alias/featuring artist kept,
      artist-less path kept, `full`-strategy behaviour unchanged.
- [x] `docs/matching-changelog.md` entry + eval delta after.

## Evidence from bg80 (2026-11-27)

The eval corpus now replays search-time ranking. Of 8374 tag-contradiction
labels, 8329 are still accepted via `unknown-artist`: when the basename has no
artist, `trackInfoCandidatesFromFilename` pushes an artist-less fallback
candidate, and it survives the artist gate even when the parent folders name a
different artist (those folder candidates are gate-rejected, the fallback is
not). So the fix belongs in how the fallback is treated when a folder-derived
artist exists and contradicts, more than in `title-only` itself.
Baseline to beat: FP 15221 (3423 fixed / 11798 fooled), good 61 (56 / 5).

## Outcome (2026-11-27)

Implemented as an artist-evidence requirement on artist-unknown candidates
(`rankPathCandidates` / `pathHasArtistEvidence`), not a penalty in
`rankResults`: fooled 11825 → 3347, 9 of 882 verified-good sources lost.
Follow-ups not done: duration-corroborated exception for artist-less
compilation rips; folder names weakly similar to the artist clearing the 0.3
gate (402 labels). Needs a server restart to take effect.
