---
# crate-sync-bg45
title: "Near-miss matches: review instead of download, manual assignment, shelve-lite"
status: completed
type: task
priority: high
created_at: 2026-04-09T00:00:00Z
updated_at: 2026-07-09T00:00:00Z
---

## Problem

Tracks that exist in Lexicon under a different version or artist name miss
auto-matching and enter the download loop unnecessarily. In `matchPlaylist`,
anything scoring below `reviewThreshold` (0.7) is confidence `low` →
`not_found` → search/download, with no human checkpoint and no way to bridge
gaps fuzzy matching can't (artist renames like "Ibbiti" → "Anna Graceman").

Data (2026-07-08): 63 matches score in the 0.5–0.65 band; 21 of those
tracks were churning in failed/wishlisted downloads.

## Scope (rewritten 2026-07-08 after the download-pipeline overhaul)

### 1. Near-miss parking (review instead of download)
When the best Lexicon candidate scores in `[nearMissThreshold, reviewThreshold)`
(propose 0.5 → 0.7), persist a `pending` match (parked, flagged near-miss)
instead of returning `not_found` — no search job is created. The Review UI
shows the closest match using the per-field `breakdown` (bg57 infra: title/
artist/album/duration sub-scores) to highlight WHAT failed — "duration off by
2:40", "artist mismatch". Confirming stops the pipeline (bg59); rejecting
releases the track to the normal download path. Every decision lands in the
bg58 match_labels corpus for free.

Trade-off accepted: genuinely-missing tracks in the band wait for review
instead of downloading immediately. Review queue is kept current (0 pending
at time of writing), so the precision win dominates.

### 2. Manual assignment
Endpoint + UI to link a Spotify track to an arbitrary Lexicon track
(search Lexicon by text, pick, confirm) writing `method: "manual"`,
`status: "confirmed"`. Covers artist-rename cases no matcher can bridge.
With bg59, confirmation automatically cleans active downloads — link once,
loop ends. Surface on Review page and/or TrackDetail.

### 3. Shelve-lite
Give-up after max wishlist retries is already terminal (bg48/55 era), but
the 146 given-up tracks sit in `failed` conflated with real failures.
Minimal version: surface them distinctly (filter on the "Gave up" error or
a dedicated `shelved` status) + bulk "retry selected" action. No automatic
monthly retries for now.

## Done elsewhere

- ~~Duration override on accept~~ — delivered by bg59 (2026-07-08):
  confirming any match, including a duration-mismatched version, removes
  the track from the download pipeline and blocks re-entry. Verified on
  this bean's original example ("House Music Machine", Pedroz).
- The "endless retry loop" from the original write-up is gone: wishlist
  retries cap at 5 and nothing resurrects given-up downloads automatically.

## Key files

- `src/services/sync-pipeline.ts` — matchTrack/matchPlaylist categorisation
- `src/config.ts` — new `matching.nearMissThreshold`
- `src/services/review-service.ts`, `web/src/pages/Review.tsx` — review flow
- `src/api/routes/matches.ts` — manual assignment endpoint
- `src/jobs/handlers/search.ts` — already guards confirmed matches (bg59)

## Tests (required)

- Near-miss band score → pending match created, NO search job.
- Below the band → not_found → search job (unchanged).
- Manual assignment writes confirmed manual match; active download rows
  for the track are cleaned (bg59 path).
- Near-miss confirm/reject both record match_labels entries.
