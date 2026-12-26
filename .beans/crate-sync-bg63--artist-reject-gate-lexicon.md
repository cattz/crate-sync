---
# crate-sync-bg63
title: "Artist-reject gate wired into Lexicon matching"
status: completed
type: bug
priority: high
created_at: 2026-08-02T00:00:00Z
updated_at: 2026-08-02T00:00:00Z
---

Epic: crate-sync-epic-matching-improvements

## Problem

Review queue's "near miss" band (score `[0.5, 0.65)`, bg45) was full of
same-title/completely-unrelated-artist pairs a human rejects on sight:

- "I'm Yours" — Miami Funk Machine vs. "I'm Yours" — Angus & Julia Stone (63%)
- "Suedehead - 2011 Remaster" — Morrissey vs. "Ironic (2015 Remaster)" —
  Alanis Morissette (54%)
- Several Stone Roses pairs matched to unrelated songs by the same artist
- "Got To Release" — Junior Sanchez vs. "Got To Be Mine" — Vulfmon (52%)

Root cause: `FuzzyMatchStrategy`'s Lexicon-context score is a plain weighted
sum (title 0.3, artist 0.3, album 0.15→redistributed when missing, duration
0.25). An exact title match alone is worth ~35% of the score — 70% of the
way to the 0.5 near-miss floor — regardless of how wrong the artist is,
because nothing in the Lexicon path vetoes on artist disagreement.

The gate mechanism (`FuzzyMatchConfig.artistRejectThreshold`, skip a
candidate outright when both artists are known and score below the
threshold) already existed and is hardcoded to 0.3 for soulseek/
post-download matching (`download-service.ts`, `acquisition-service.ts`,
`orphan-rescue.ts`) — but `MatchingConfig` (the Lexicon path's config type)
had no field for it, so `sync-pipeline.ts`'s Lexicon matcher construction
could never set it.

## Fix — DONE 2026-08-02

- `MatchingConfig.artistRejectThreshold` (new, default `0.3`) —
  `src/config.ts`.
- `createMatcher()` takes an optional 4th `artistRejectThreshold` param,
  threaded to `FuzzyMatchStrategy` — `src/matching/index.ts`.
- `sync-pipeline.ts`'s three Lexicon `createMatcher(...)` calls now pass
  `this.config.matching.artistRejectThreshold`.
- `local-source.ts`'s `MATCH_CONFIG` (lexicon-context local-file matcher)
  also gets `artistRejectThreshold: 0.3` for consistency.
- `evalCorpus` (`src/matching/eval.ts`) gained the same default so the eval
  harness measures what production actually does, instead of understating
  the matcher's real precision.

## Retroactive cleanup

The gate only changes what NEW matcher runs produce. Already-`pending` rows
are never revisited by normal sync (a track with an existing pending match
that no longer finds a qualifying candidate just falls into `notFound` with
no DB write — traced this precisely before building the fix) or by the old
`POST /api/matches/revalidate` (dead-target handling only; per-playlist
Re-scan doesn't touch it either and would additionally queue a duplicate
search).

- New `ReviewService.rescorePendingLexiconMatches()`
  (`src/services/review-service.ts`) — re-runs the current matcher against
  every pending Lexicon match; auto-rejects whatever no longer qualifies.
  Original `method` kept (not `manual`) so the corpus label attributes the
  false positive to the matcher, not a human decision; a fresh download is
  queued (`origin: "review_rejected"`), same as a real reject. Matches that
  still qualify are left untouched — never auto-confirms.
- Wired into `POST /api/matches/revalidate`
  (`src/api/routes/matches.ts`) — the Revalidate button (`web/src/pages/
  Review.tsx`) is now always visible (previously gated behind
  `awaitingRematch > 0`) and its result line reports rescored/rejected
  counts. Reusable for every future matcher/threshold tuning, not just this
  fix.
- Ran once against the live DB: **40 pending matches re-scored, 17
  auto-rejected** — every wrong-artist example from the motivating report
  (Miami Funk Machine/Angus & Julia Stone "I'm Yours", Junior
  Sanchez/Vulfmon "Got To Release", Moon Boots/Young Fathers "Get On Up",
  Stone Roses/Dakar & Grinser, Joy Division/R Plus, +11 more). Confirmed
  idempotent — an immediate re-run rejected 0 more.
- **Correction**: the "auto-queued download" these 17 rejects triggered
  turned out to be dead code — see bg66. The actual cleanup for these
  tracks came from re-scanning their 22 affected playlists directly
  (`POST /api/playlists/:id/rescan`, which queues real `search` jobs) plus
  bg66's backfill script for the underlying dead-row pattern.

## Eval

`mise run matcher:eval` against the live DB (283 labels, incl. 77
lexicon-context labels the 2026-07-08 fixture snapshot didn't have —
re-exported to `src/matching/__tests__/fixtures/labels.json`):

- Before: fixed 72 / fooled 131.
- After: fixed 111 / fooled 92.
- **39 newly fixed, 0 newly bad.** Confirmed-good matches unaffected (55
  kept / 5 pre-existing regressed, unrelated string-collision cases).

`npx vitest run` — 99/99 passing (matching suite), fixture invariants green.

## Notes

- Blank-artist candidates (Lexicon tagging gap — the whole
  "Artist - Title" crammed into one field, or artist missing outright) still
  bypass the gate by design (bg49: "unknown ≠ mismatch") and are the largest
  remaining fooled cause (51/92). That's a tag-quality problem, not a scoring
  one — separate follow-up, not attempted here.
- No Settings UI control added for `artistRejectThreshold` (unlike
  `nearMissThreshold`/`autoAcceptThreshold`/etc.) — kept scope to the backend
  fix; can add a slider later if 0.3 needs tuning per-library.
