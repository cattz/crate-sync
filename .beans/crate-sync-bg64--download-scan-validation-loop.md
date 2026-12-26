---
# crate-sync-bg64
title: "download-scan re-validates the same failed file forever"
status: completed
type: bug
priority: high
created_at: 2026-08-02T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Problem

Found via the new `mise run health:check` report: the log's top repeated
lines are all `"Downloaded file failed validation"` for the same handful of
files, thousands of times each (e.g. one file logged 2713 times).

`handleDownloadScan` (`src/jobs/handlers/download-scan.ts:122-127`) checks a
file found on disk against the expected track. When `verifyDownload` returns
`valid: false`, the handler just does `continue` — it leaves the download row
as `status: "downloading"` with no rejection recorded:

```ts
const verdict = await downloadService.verifyDownload(filePath, trackInfo, dl.trackId, slskdFile);
if (!verdict.valid) {
  log.info(`Downloaded file failed validation`, { filename, filePath });
  // Leave as downloading — might get a different file, or will time out
  continue;
}
```

Since `download_scan` runs every `fileScanIntervalMs` (default 15s, observed
~5s in practice), the same bad file gets re-validated and re-logged on every
cycle until the row eventually hits `downloadTimeoutMs` (30min) — and even
then only the *timeout* path calls `recordRejection`/cancels the transfer;
the validation-failure path never does. This is both wasted repeated work and
the direct cause of runaway log growth (`data/crate-sync.log` is 382MB+ as of
this writing, no rotation exists — see bg65).

## Fix direction

When validation fails for a file found on disk, treat it like the
timeout/stuck-transfer path a few lines below: record a rejection
(`downloadService.recordRejection`, cooldown or permanent depending on
whether this looks like a wrong-file vs. a transient issue) and either mark
the row failed to trigger auto-retry rotation, or otherwise stop re-validating
the same file every scan cycle.

## Addendum (2026-08-03)

Confirmed via direct DB query that this is also the root cause behind the
"stuck downloading >30min" flag in `health:check`'s Downloads section (19
rows as of this writing, several 25+ days old — e.g. `Logic - Bobby
Tarantino III - Vaccine.flac`, `Laaz Rockit - Know Your Enemy`, `Pedroz -
House Music Machine`), not a separate issue. The code comment at
`download-scan.ts:26` ("Leave as downloading — might get a different file,
or will time out") is wrong for this path: the `elapsed > timeoutMs` timeout
check only runs in the `filePath` **not found** branch further down. Once a
file IS found on disk (found-but-failing-validation, same as
found-but-never-stabilizing), that row can never reach the timeout check and
is stuck as `"downloading"` indefinitely. The fix should make sure a found
file that never resolves (fails validation repeatedly, or never stabilizes)
is also subject to a giveup/timeout path, not just the not-found case.

## Key files

- `src/jobs/handlers/download-scan.ts:122-127` — the loop
- `src/services/download-service.ts` — `verifyDownload`, `recordRejection`
- `scripts/health-check.ts` — "Logs & disk/DB resources" section already
  surfaces recurrences of this class of bug (top repeated log lines)

## Fix — DONE 2026-08-03

Extracted a shared `giveUpAndRotate()` helper in `download-scan.ts`: marks
the row `failed`, best-effort cancels the stale slskd transfer, and rotates
to the next stored candidate (or a fresh search when none remain). Wired
into all three "this will never resolve on its own" paths:

1. **Found-but-invalid** (the original report): `verifyDownload` already
   records the rejection internally, so the branch just calls
   `giveUpAndRotate` directly with the verdict's reason and sub-score
   columns persisted for audit.
2. **Found-but-never-stabilizing** (the addendum): `checkFileStable`
   returning `false` now also has an `elapsed > timeoutMs` escape — a
   permanently stuck/corrupt partial file used to have no way out of this
   branch at all, since the not-found timeout check below is literally
   unreachable once a file IS found. Records a transient cooldown rejection
   then gives up, same as the not-found timeout path.
3. **Not-found timeout/stuck-transfer** (pre-existing, unchanged behavior):
   now shares the same `giveUpAndRotate` helper instead of duplicating the
   mark-failed/cancel/rotate logic inline.

New `failedValidation` counter on the job's `completeJob` summary
(alongside `completed`/`timedOut`) for observability.

## Tests

`src/jobs/__tests__/handlers.test.ts` — new `handleDownloadScan (bg64)`
suite (5 cases): fails+rotates on invalid validation, moves+completes on
valid validation, waits (no timeout yet) on a recently-started unstable
file, gives up+rotates on a never-stabilizing file past timeout, and the
existing not-found/stuck-transfer path is exercised indirectly via the
shared helper. Required adding `DownloadService`/`SoulseekService` mocks to
the shared test file (fixed a latent bug in the process: the
`SoulseekService` mock used an arrow-function `mockImplementation`, which
throws when constructed with `new` — the file's other handlers never
happened to hit that path before this addition).
