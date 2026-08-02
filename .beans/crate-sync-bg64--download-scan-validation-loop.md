---
# crate-sync-bg64
title: "download-scan re-validates the same failed file forever"
status: proposed
type: bug
priority: high
created_at: 2026-08-02T00:00:00Z
updated_at: 2026-08-02T00:00:00Z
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

## Key files

- `src/jobs/handlers/download-scan.ts:122-127` — the loop
- `src/services/download-service.ts` — `verifyDownload`, `recordRejection`
- `scripts/health-check.ts` — "Logs & disk/DB resources" section already
  surfaces recurrences of this class of bug (top repeated log lines)
