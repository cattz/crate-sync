---
# crate-sync-bg53
title: Real-time completion via SignalR + early queued-source switching
status: completed
type: feature
priority: medium
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul

## Problem

Download completion is detected by filesystem polling (scanner every 15–60s + 5s `checkFileStable` wait), adding ~1 minute of latency per track — while `slskd-hub.ts` already maintains a SignalR connection receiving ENQUEUED / PROGRESS / COMPLETED / FAILED events that aren't driving the pipeline. Worse, a download stuck in "Queued, Remotely" is indistinguishable from one that's progressing, so bad sources burn the full 30-minute `downloadTimeoutMs` before rotation (bg51).

## Expected behavior

- COMPLETED event → validate + move immediately (reuse scanner's validate/move logic, extracted to a shared function).
- FAILED event → rotate to next candidate (bg51) immediately instead of waiting for timeout.
- Remotely-queued detection: if a transfer sits in "Queued, Remotely" beyond a threshold (e.g. 3–5 min, configurable), cancel it, apply bg48 cooldown, rotate source. Progressing transfers keep the long timeout.
- Scanner remains as fallback safety net at its current interval (same pattern as the webhook fallback in the multi-source epic).

## Key files

- `src/services/slskd-hub.ts` — event wiring
- `src/jobs/handlers/download-scan.ts` — extract validate/move into shared service function
- `src/jobs/runner.ts` — hub lifecycle / fallback interval logic
- `src/config.ts` — `remoteQueueTimeoutMs` knob

## Tests (required — file moves)

- COMPLETED event validates and moves the file, updates downloads row.
- FAILED event triggers candidate rotation without a 30-min wait.
- Queued-beyond-threshold triggers cancel + cooldown + rotation.
- Scanner fallback still completes a download when the hub is disconnected.

## Outcome (2026-07-08)

Scope reassessed at implementation time: items 1-2 already existed —
handleTransferCompleted validates/moves on COMPLETED (pre-epic), and
handleTransferFailed rotates on FAILED since bg51. The remaining gap was
early queued-source switching, implemented in the SCANNER rather than
hub state-tracking (robust to hub disconnects, no in-memory state):
past soulseek.remoteQueueTimeoutMs (default 5min), the scanner queries
the slskd transfer; if it is queued/errored/cancelled/missing with zero
bytes transferred, it is cancelled, cooldown-rejected, and rotated via
createNextAttemptJob. Progressing transfers keep downloadTimeoutMs.
Also catches transfers whose FAILED event was missed while the hub was
down. Tests: stuck-queued rotates, progressing untouched, vanished
transfer rotates; COMPLETED/FAILED covered by existing suites. 576
passing. The "extract shared validate/move" refactor noted in the bean
was unnecessary for this scope and remains a possible future cleanup.
