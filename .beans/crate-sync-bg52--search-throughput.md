---
# crate-sync-bg52
title: "Search throughput: concurrency, dead stabilization wait, strategy resume"
status: completed
type: task
priority: high
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul

## Problem

Searching is the pipeline's throughput floor: ~20s best case, ~2.5min worst case per track. A 100-track playlist spends 35 minutes to 4 hours just searching.

## Current behavior

1. **Global serialization**: all searches share a mutex with `searchDelayMs: 5000` between POSTs (`soulseek-service.ts:58-74`), so search jobs occupy job-runner slots while waiting on each other.
2. **Dead stabilization wait**: `waitForSearch` requires the result count stable for `STABILIZE_MS = 4000` even *after* slskd reports the search Completed — results cannot change after completion, so this adds up to 4s + 2s poll granularity per search for nothing (`soulseek-service.ts:224`, same in batch at :428).
3. **Strategy resume unimplemented**: the search payload carries `queryIndex`, checked at `search.ts:45-51`, but `searchAndRank` always restarts at strategy 0 — every retry re-runs searches that already came up empty.

## Expected behavior

- Allow 2–3 concurrent slskd searches (semaphore instead of mutex) with a shorter inter-POST delay; keep both configurable (`searchConcurrency`, `searchDelayMs`). Stay conservative by default — server bans are the risk being managed.
- Accept results immediately once state is Completed; keep stabilization only while InProgress.
- Implement `queryIndex` resume: `searchAndRank(track, trackId, startIndex)`; retries increment the index; exhausted strategies → wishlist.

## Key files

- `src/services/soulseek-service.ts` — search lock, `waitForSearch`, `waitForSearchBatch`
- `src/services/download-service.ts` — `searchAndRank` signature
- `src/jobs/handlers/search.ts` — pass and increment `queryIndex`
- `src/config.ts` — new `searchConcurrency` knob

## Tests

- Semaphore allows N concurrent, enforces delay between POSTs.
- Completed search returns without extra stabilization wait (fake timers).
- Retry with `queryIndex: 1` skips strategy 0; exhaustion path fails the job.

## Outcome (2026-07-08)

Implemented, adjusted for the 2026-07-07 field finding that slskd
hardcodes outbound search concurrency to 2 and queues the rest:
"parallelize" became "bound in-flight searches to slskd's capacity".
- rateLimitedSearch holds a global slot (searchConcurrency, default 2)
  for POST→results, plus the existing min-delay between POSTs. Slot
  transfer on release avoids cap overshoot.
- waitForSearch accepts results as soon as state is Completed; the 4s
  stabilization wait (which only ever ran post-completion) is removed.
  MIN_SEARCH_WAIT kept as safety margin for 0-result acceptance.
- searchAndRank(track, trackId, startIndex) + handler passes
  payload.queryIndex. Producers currently send 0 by design: bg48/bg51
  rejection filtering already advances re-searches to later strategies
  automatically, so an explicit index is only needed by future callers.
- Search timeout remains 90s (covers slskd queue bursts).
Suite at 570 passing.
