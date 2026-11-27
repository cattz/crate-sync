---
# crate-sync-bg80
title: "Feed validation rejections into the matcher-eval corpus (search-time view)"
status: todo
type: feature
priority: high
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
---

## Problem

Every post-download validation rejection is already persisted permanently in
`rejections` (`context = source_acquisition`, `expires_at IS NULL`):

| reason | rows (= distinct track+file pairs) | tracks | since |
|---|---|---|---|
| Tag contradiction | 8031 | 369 | 2026-08-02 |
| Score below threshold | 3016 | 284 | 2026-03-31 |
| Duration mismatch | 199 | 74 | 2026-04-15 |

But only 151 of them are in `match_labels` (`source = backfill`), because:

1. `scripts/backfill-match-labels.ts` was last run around 2026-07-08 (bg58).
2. `parseRejectionReason` (`src/matching/label-backfill.ts`) only knows the
   `Score …` and `Duration mismatch …` formats. The `Tag contradiction …
   (tags: "A - T")` format, the largest group, was added later and is skipped.
3. Backfilled candidates are built from the file's tags, which is the evidence
   validation already used to reject them. Replaying them through
   `FuzzyMatchStrategy` therefore always reads "fixed", and says nothing about
   the actual failure: **search-time ranking** accepted the candidate from its
   remote path/filename before any tags existed.

## Work

- [ ] Parse the `Tag contradiction` reason (tags artist/title).
- [ ] Store the search-time view on the candidate: `trackInfoFromFilename(path)`
      (+ path-derived artist), next to the tag view. Have the eval score the
      ranking view for `post-download` labels, or add a `soulseek-ranking`
      context, so "fooled" means "ranking would still pick it".
- [ ] Keep these labels distinguishable (`source: backfill`, plus the reason
      kind), since they are verifier verdicts, not human ground truth. Score-below
      rows near threshold can be false negatives (e.g. "This Must Be the Place
      (Naive Melody) (2005 Remaster)" at 0.47), so exclude them or route a sample
      to review instead of labelling them all `false_positive`.
- [ ] Tests for the new parser case and candidate builder; re-run the
      idempotent backfill; record the corpus-size jump and the new eval baseline
      in `docs/matching-changelog.md` (corpus change, not a matcher change).
- [ ] Optional: run the backfill on a schedule (or on each rejection insert)
      so the corpus keeps growing without manual runs.

Unblocks measuring bg79.
