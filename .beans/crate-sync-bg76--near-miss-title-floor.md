---
# crate-sync-bg76
title: "Near-miss parking requires title evidence (review-queue flood)"
status: completed
type: task
priority: high
created_at: 2026-08-06T00:00:00Z
updated_at: 2026-08-06T00:00:00Z
---

## Problem

Review queue hit **3,129 pending** — 2,958 near-misses parked by the Aug-2
bulk re-match, scored by the pre-bg63 matcher on the stale bg70 server.
Revalidate (bg63) cleared only 619. Analysis of the 2,363 survivors:

- 93% had title similarity < 0.55 (1,410 at ~0.3 — different songs)
- 72% paired against blank-artist Lexicon tracks: the 0.5 unknown-artist
  neutral bypasses the artist gate by design (bg63's documented follow-up)
- duration similarity (weight ~0.29) was carrying the weighted sum into
  the 0.5+ band
- only ~150 rows had title ≥ 0.6 (62 exact-title) — the genuine
  "same song, something else off" candidates the feature exists for

## Fix

`matching.nearMissTitleFloor` (default **0.6**, user-chosen over 0.55) via
a shared `qualifiesForReviewParking(score, breakdown, cfg)` predicate
(`src/matching/index.ts`):

- score ≥ notFoundThreshold → genuine proposal, always parks (unchanged)
- score in [nearMiss, notFound) → parks only if breakdown.title ≥ floor
- no breakdown (non-fuzzy path) → score-only behavior (unchanged)

Applied at all three sync-pipeline parking sites (single-track match,
matchPlaylist, dry-run mirror) and in `rescorePendingLexiconMatches`, so
Revalidate retroactively clears the flood. Config PATCH support in the
status route.

## Protocol

- `mise run matcher:eval` before AND after: zero delta (parking is
  downstream of scoring). Entry in docs/matching-changelog.md 2026-08-06;
  bg63 entry's Observed updated with the Aug-5 revalidate outcome (619).
- 6 predicate tests + 2 rescore behavior tests (flood shape rejected,
  exact-title rescue kept). Full suite 805 green.

## Follow-ups

- The blank-artist Lexicon tracks themselves are a tagging gap — worth a
  Lexicon-side retag pass someday; the floor only stops them flooding
  review.
- Tracks no longer parked fall to not_found → normal search/download path;
  expect a temporary bump in search jobs after the retroactive Revalidate.
