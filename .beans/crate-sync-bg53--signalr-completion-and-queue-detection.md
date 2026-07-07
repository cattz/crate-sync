---
# crate-sync-bg53
title: Real-time completion via SignalR + early queued-source switching
status: todo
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
