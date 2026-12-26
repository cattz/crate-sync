---
# crate-sync-bg54
title: Duration gate at ranking time (stop wrong-version churn)
status: completed
type: bug
priority: medium
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul

## Problem

Wrong versions (extended mix vs radio edit) rank at ≥0.9, download, then get rejected by *validation's* >30s duration rule — costing a full download + 30-minute timeout cycle per wrong version. Remix-heavy popular tracks can churn through several of these before finding the right file.

## Current behavior

- `fuzzy.ts:244-246` — when titleScore ≥0.9 and artScore ≥0.9, score is floored at 0.9 even when `durScore` is ~0 (known duration conflict).
- Remix-strip fallback (`fuzzy.ts:191-201`) makes "Song" ≈ "Song (Extended Mix)" with titleScore 1.0, which then triggers that floor.
- Validation rejects >30s mismatches only *after* download (`download-service.ts:648-656`); scanner leaves the row "downloading" until timeout.

## Expected behavior

- When the candidate's duration is KNOWN and differs by more than the validation threshold (30s), do not apply the 0.9 floor — let the duration term drag the score down (or demote below auto-download threshold) so correctly-timed candidates rank first.
- Unknown candidate duration keeps current behavior (uncertain, not penalized).
- Keep the validation check as the final backstop.

## Key files

- `src/matching/fuzzy.ts` — score floor condition
- `src/matching/__tests__/fuzzy.test.ts`

## Tests

- Same title/artist, duration +180s, duration known → ranks below a same-title candidate with matching duration.
- Duration unknown → floor still applies (no recall regression).
- Legit album-vs-single duration wobble (<30s) unaffected.

## Outcome (2026-07-08)

Implemented. The 0.9 score floor in fuzzy.ts is skipped when both
durations are known and differ by > DURATION_CONFLICT_MS (30s, aligned
with moderate validation). Duration weight then drags wrong versions
below the auto-pick zone while correctly-timed candidates keep ≥0.9.
All three bean tests added; suite at 573 passing.
