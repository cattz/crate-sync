---
# crate-sync-bg48
title: Stop infinite retry loop on download timeout
status: completed
type: bug
priority: critical
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul

## Problem

When a download times out, the scanner marks the row failed and enqueues a fresh search — but never records a rejection for the file that timed out. Ranking is deterministic, so the new search picks the exact same file from the same user, downloads, and times out again. Because the re-search "finds results", the wishlist retry cap never engages. The loop runs forever at ~1 attempt per 35 minutes. This is the primary reason popular tracks with plenty of sources never arrive.

## Current behavior

- `download-scan.ts:142-188` — on timeout: sets status=failed, creates a new search job (`queryIndex: 0`). No `recordRejection` call for `username:filename`.
- The stale transfer is never cancelled in slskd; it stays queued remotely and may complete later as an orphan.
- Separately, `download-service.ts:724-728` (`acquireAndMove` catch-all) records a *permanent* rejection for any error including transient network blips — the opposite problem.

## Expected behavior

- On timeout, record a rejection for the timed-out `username:filename` so the next search ranks a different source. Use a **time-boxed cooldown** (e.g. 24h expiry), not a permanent rejection — the user may just have been offline.
- Cancel the stale transfer via the slskd transfers API so it stops consuming remote queue slots.
- Add a transient/permanent distinction (or `expiresAt`) to the rejections table. Permanent: validation failures (wrong song, corrupt file). Transient with expiry: timeouts, network errors, "Too many files".
- Rejection filtering in `rankResults` must skip expired transient rejections.

## Key files

- `src/jobs/handlers/download-scan.ts` — timeout branch
- `src/db/repositories/rejection-repository.ts`, `src/db/schema.ts` — expiry column + migration
- `src/services/download-service.ts` — `rankResults` rejection filter, `acquireAndMove` catch
- `src/services/soulseek-service.ts` — add transfer cancel endpoint call

## Tests (required — destructive DB state)

- Timeout records a cooldown rejection and the next ranking excludes that file.
- Expired cooldown re-admits the file.
- Validation failure still records a permanent rejection.
- Transient network error does NOT permanently blacklist a candidate.
- Timeout cancels the slskd transfer (mock API).

## Outcome (2026-07-07)

Implemented. `expires_at` added to rejections (migration 0013); repository
insert is now an upsert that refreshes reason/expiry, and both find methods
exclude expired cooldowns. `SoulseekService.cancelDownload()` cancels the
stale transfer by id (best-effort). Cooldown rejections (24h,
`TRANSIENT_REJECTION_COOLDOWN_MS`) recorded on: scan-timeout
(download-scan.ts), SignalR transfer-failed (transfer-event.ts), and
transient download errors in `acquireAndMove`. Validation failures remain
permanent. Covered by new rejection-repository test suite + updated
handler/service/soulseek tests (542 passing).
