---
# crate-sync-bg58
title: "False-match corpus and matcher eval harness"
status: completed
type: task
priority: high
created_at: 2026-07-08T00:00:00Z
updated_at: 2026-07-08T00:00:00Z
---

Epic: crate-sync-epic-matching-improvements

## Problem

When a bad match is rejected, we learn nothing: `rejections` stores a free-text
reason and the pair is suppressed, but the *features* that let the false positive
through (sub-scores, normalized strings, which fallback fired) are gone. Matcher
changes (thresholds, normalization, bg56) are tuned by anecdote — there is no way
to check a change against the failures that actually happened. The project design
notes call for a central false-match list; this bean makes it structured and
useful.

## Scope

### 1. Labeled match corpus (do early — it grows over time) — DONE 2026-07-08

- New `match_labels` table: `label` (`false_positive | confirmed_good`),
  expected TrackInfo (Spotify side: title/artist/album/durationMs/isrc/spotifyId),
  candidate TrackInfo (path, tags, duration), full sub-score breakdown
  (title/artist/album/duration + final score), threshold + strictness in force,
  which fallback produced the winning title score (plain / remix-stripped /
  DJ-suffix-stripped), matcher context, `source` of the label
  (`review | library_verify | manual`), createdAt.
- Write path: every manual rejection of a downloaded/matched file (review UI,
  bg57 verify flow) records a `false_positive`; confirmations record
  `confirmed_good`. Requires the matcher to expose its score breakdown — small
  change to `FuzzyMatchStrategy.match` (`src/matching/fuzzy.ts`) to return
  sub-scores on `MatchResult` (additive, existing callers unaffected).
- This is also the project's central false-match list: rejection memory keys
  (`rejections`) stay the enforcement mechanism; `match_labels` is the evidence.
- Backfill what we can: existing `rejections` rows with score-threshold reasons
  parse into approximate labels (best-effort, flagged `backfilled`).

### 2. Eval harness — DONE 2026-07-08

- `scripts/matcher-eval.ts` + `mise run matcher:eval`: replays every label
  through the current matcher and reports precision/recall, per-rule breakdown
  (which fallback/threshold each false positive would now hit), and a diff vs
  the last run (fixed / regressed / unchanged).
- Vitest suite over an exported fixture snapshot (`src/matching/__tests__/
  fixtures/labels.json`, refreshed via a script — DB not required in CI) with
  two invariants: no `confirmed_good` drops below the review threshold, and a
  pinned set of `false_positive`s stays below auto-accept.
- Every bg56 normalization change and any threshold change must show its
  matcher-eval diff before commit.

### 3. Close the loop (analysis, not automation) — DONE 2026-07-08 (byCause report in matcher:eval; library_verify label source lands with bg57 pt2)

- A small report (CLI table or docs snippet) grouping false positives by cause:
  unknown-artist 0.5 uncertainty, remix-strip collisions, missing-duration gate
  bypass, album-weight redistribution, etc. — so the next tuning bean is chosen
  by data. No automatic threshold adjustment; changes stay reviewed code.

## Key files

- `src/db/schema.ts` + migration — `match_labels`
- `src/matching/fuzzy.ts` — expose sub-score breakdown on `MatchResult`
- `src/matching/types.ts` — `MatchResult` extension
- `src/services/review-service.ts` — label on confirm/reject
- `scripts/matcher-eval.ts`, `mise.toml` task
- `src/matching/__tests__/` — fixture-based invariants

## Tests

- Labels written on reject/confirm with complete feature payloads (both review
  and bg57 verify paths).
- Sub-score breakdown: composite score reproducible from persisted parts.
- Eval harness on a synthetic corpus: known-good matcher passes, an injected
  regression (e.g. lowered threshold) is flagged.
- Backfill parser: threshold-reason rows produce labels; unparseable rows are
  skipped, never invented.
