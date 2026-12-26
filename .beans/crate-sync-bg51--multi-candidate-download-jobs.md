---
# crate-sync-bg51
title: Multi-candidate download jobs (re-opens slskd-vqmi)
status: completed
type: bug
priority: high
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul

## Problem

The job path sends exactly ONE file per download job (`ranked[0]`). Any candidate failure costs a full re-search (5s rate-limit + 15–40s search) before the next candidate is tried. Bean **slskd-vqmi** ("Fallback to next candidate on download failure") is marked `completed`, but its fix is NOT in the current code: there is no candidates column in the downloads schema, the search handler persists only the top candidate (`search.ts:155-179`), and the timeout path re-searches from scratch (`download-scan.ts:160-181`). Either it regressed or was closed without the persistence part. The working fallback loop that does exist (`downloadFromSearchResults`, download-service.ts:498-519) lives in the dead `downloadBatch` path (see bg55).

## Expected behavior

- Search handler stores the top N candidates (e.g. 5) in the download job payload / downloads row (JSON column), ranked per bg50.
- Download handler / scanner rotates to the next untried candidate on failure or timeout — without a new search job.
- Rejection memory (incl. bg48 cooldowns) filters the candidate list at rotation time.
- Only when all stored candidates are exhausted: fall back to re-search (resuming at the next query strategy — see bg52), then wishlist.

## Key files

- `src/jobs/handlers/search.ts` — persist candidate list
- `src/jobs/handlers/download.ts` — pick next untried candidate
- `src/jobs/handlers/download-scan.ts` — rotate instead of re-search on timeout
- `src/db/schema.ts` — candidates JSON column + migration
- `.beans/slskd-vqmi--fallback-to-next-candidate-on-download-failure.md` — update status/notes to reflect regression

## Tests (required — destructive DB state)

- Candidate 1 timeout → candidate 2 attempted with no new search job.
- Rejected candidates skipped during rotation.
- All candidates exhausted → re-search created once, then wishlist path engages.
- Downloads row transitions stay consistent across rotations (no duplicate active rows per track — coordinate with bg55).

## Outcome (2026-07-08)

Implemented. New src/jobs/candidate-rotation.ts hosts the shared logic:
parseCandidates / filterRejectedCandidates / createNextAttemptJob. Search
handler passes top-5 candidates in the download payload; download handler
filters rejections, prefers a candidate whose user has a free per-user
slot (deferring only when ALL are limited), and persists the viable list
in the new downloads.candidates column (migration 0015). Scan-timeout and
SignalR transfer-failed paths rotate via createNextAttemptJob — a re-search
only happens once all candidates are rejected. Old single-file payloads
still work. All bean tests added; suite at 566 passing.
