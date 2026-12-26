---
# crate-sync-bg61
title: "Confirm retires sibling pending Lexicon matches"
status: completed
type: bug
priority: medium
created_at: 2026-07-13T00:00:00Z
updated_at: 2026-07-13T00:00:00Z
---

Epic: crate-sync-epic-matching-improvements

## Problem

A track could show a *pending* match alongside a *confirmed* one (reported on
"Stardust — Music Sounds Better With You"). Root cause chain:

1. April: fuzzy matcher parks Lexicon target A as pending.
2. Target A is later deleted from Lexicon → the pending row becomes a hidden
   dead-target match (waits for revalidate; Track Detail still shows it).
3. Re-match runs: pipeline reuses only *confirmed* matches, so it re-matches
   and finds target B → new row (different targetId = different upsert key).
4. User confirms B. `confirm()` flipped only that row — unlike `assign()`,
   it never retired sibling pending matches. The stale row stays pending
   forever.

## Fix — DONE 2026-07-13

`ReviewService.confirm()` (lexicon targets) and `manualAssign()` now retire
all other pending spotify→lexicon matches for the same track:

- Status → `rejected`, **original method kept** (not `manual`): lands in the
  re-evaluable system-rejected pool (re-proposable if a future re-match scores
  ≥ `notFoundThreshold`), NOT in never-re-propose user-rejection memory.
- **No corpus label** for superseded siblings — the user never judged them.
- Covers all entry points: Review page, Track Detail, Matches page PUT, and
  bulk confirm (all route through `ReviewService`).

## Tests

`review-service.test.ts` — sibling retired with method kept; no corpus label
written; confirmed/rejected siblings untouched; other tracks untouched;
manualAssign covered.

## Notes

- Matching-changelog entry added (eval delta was pure corpus growth — 8 new
  real-world labels between snapshots; eval path doesn't import
  review-service).
- The dead-target half of the original report (64 rows awaiting rematch) is
  pre-existing designed behavior: `POST /api/matches/revalidate` or per-
  playlist Re-scan clears them.
