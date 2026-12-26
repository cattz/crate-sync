---
# crate-sync-bg50
title: Rank sources by uploader quality (slots, queue, speed)
status: completed
type: feature
priority: high
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul

## Problem

For a popular track with 300 results, dozens of candidates tie at score ~1.0 and the winner is effectively arbitrary — often a user with a 500-deep queue or no free slot. That download stalls for the full 30-minute timeout. slskd returns `hasFreeUploadSlot`, `queueLength`, and `uploadSpeed` per response, but `flattenSearchResponse` discards them.

## Current behavior

- `soulseek-service.ts:482-499` — `flattenSearchResponse` copies file fields only; response-level attributes dropped.
- `src/types/soulseek.ts` — `SlskdFile` has no uploader-quality fields.
- `download-service.ts:247-248` — ranking sorts by fuzzy score only; ties broken by arrival order.

## Expected behavior

- Extend `SlskdFile` with `hasFreeUploadSlot`, `queueLength`, `uploadSpeed` copied from the response envelope.
- Ranking: fuzzy score remains primary, but among candidates within a small score band (e.g. 0.05), prefer free-slot users, then lower queueLength, then higher uploadSpeed. Consider a hard demotion (not exclusion) for no-slot + long-queue users.
- Log chosen source quality in the strategy log for diagnostics.

## Key files

- `src/types/soulseek.ts` — SlskdFile fields
- `src/services/soulseek-service.ts` — `flattenSearchResponse`
- `src/services/download-service.ts` — `rankResults` tie-breaking
- `src/jobs/handlers/search.ts` — payload passes new fields through (coordinate with bg51)

## Tests (required)

- Equal-score candidates: free-slot user wins over queued user.
- Clearly better fuzzy score still beats better queue stats.
- Missing quality fields (older slskd) degrade gracefully to current behavior.

## Outcome (2026-07-08)

Implemented. SlskdFile carries hasFreeUploadSlot/queueLength/uploadSpeed
(copied per-file from the response envelope in flattenSearchResponse).
rankResults sorts by 0.05-bucketed score, then free slot, queue length,
upload speed, then exact score — bucketing keeps the comparator
transitive. Unknown queueLength ranks worst-in-bucket (unknown = risk).
All bean tests added; suite at 560 passing.
