---
# crate-sync-bg66
title: "Reject's auto-queued download was dead code"
status: completed
type: bug
priority: high
created_at: 2026-08-02T00:00:00Z
updated_at: 2026-08-02T00:00:00Z
---

Epic: crate-sync-epic-matching-improvements

## Problem

Found while re-scanning playlists to clear out bg63's auto-rejected
near-misses: `ReviewService.reject()` (and bg63's
`rescorePendingLexiconMatches()`) "auto-queued a download" by inserting a
bare `downloads` row with `status: "pending", origin: "review_rejected"`.

Nothing in the app ever reads `downloads.status === "pending"` — no job, no
scheduled sweep (`download-scan` only watches `"downloading"`,
`wishlist_run` only watches `"wishlisted"`, `orphan_rescue` only watches
`"done"`/`"downloading"`/`"wishlisted"`/`"failed"`). The row was inert on
arrival. Also, `downloads` has no unique constraint, so the `try/catch`
guarding the insert against "duplicates" never actually caught anything —
every reject wrote a fresh row regardless.

Queried the live DB: **89 rows** stuck at `status: pending, origin:
review_rejected` going back to **2026-07-08** — a month of rejected review
matches (both manual clicks and bg63's rescore) that silently never
triggered a real search. Only 8 of 97 total `review_rejected` downloads ever
reached `done`/`failed`, via unrelated paths (e.g. a playlist Re-scan
happening to cover the same track).

## Fix — DONE 2026-08-02

`reject()` and `rescorePendingLexiconMatches()` now call a new
`ReviewService.queueSearchForTrack()` (`src/services/review-service.ts`)
instead of writing the inert row: it queues a real `search` job — the SAME
mechanism playlist Re-scan uses (`src/jobs/handlers/lexicon-match.ts`) —
deduped against any already queued/running search job for the track (same
check `lexicon-match.ts` uses). No-ops if the track isn't in any playlist
(a search job payload needs one) or if the service instance has no raw DB
handle (hand-built repository mocks in a couple of confirm-only tests).

`ReviewServiceDeps` gained an optional `db` field so `queueSearchForTrack`
can run its dedup query and job insert against the SAME db the rest of the
service instance uses — routing through `createJob()`'s internal
`getDb()` singleton would have silently missed test databases (caught this
via 4 failing tests before it ever reached production).

## Backfill

`scripts/backfill-orphaned-review-rejects.ts` (`mise run
downloads:backfill-orphaned-rejects`) — for each of the 89 orphaned rows:
queue a real search job (deduped the same way) if none already exists, then
delete the dead row regardless. Run once against the live DB: **59 search
jobs created, 30 already had one queued** (mostly from the bg63 playlist
Re-scan run moments earlier), **0 skipped**. Confirmed 0 `review_rejected/
pending` rows remain afterward.

## Tests

`review-service.test.ts` / `review-api.test.ts` — reject, bulkReject, and
the placed-file reject path all assert a `search` job is queued (not a
`downloads` row); idempotent-reject and still-qualifies rescore paths assert
no job is queued. All required seeding a playlist for the track, which the
old dead-row insert never needed — a good sign this exercises real behavior
now instead of a no-op.

## Notes

- Not a `docs/matching-changelog.md` entry — no scoring/threshold/veto logic
  changed, this is a downloads/job-queue pipeline fix.
- `bulkReject()`'s return field is still named `downloadsQueued` (also used
  by the CLI's `review reject --all` output) — left as-is since renaming is
  a bigger, unrelated API surface change; the semantics ("a download will
  happen") are still accurate even though the mechanism changed.
