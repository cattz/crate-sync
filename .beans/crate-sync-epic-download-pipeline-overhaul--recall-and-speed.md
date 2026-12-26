---
# crate-sync-epic-download-pipeline-overhaul
title: "Download pipeline overhaul: recall + speed"
status: completed
type: epic
priority: high
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

## Purpose

Fix the two chronic symptoms of the Soulseek download pipeline:

1. **Popular songs never download** despite hundreds of network results.
2. **Throughput is far slower** than the network allows.

Root causes identified in the 2026-07-07 architecture review:

- The artist gate rejects every file not named "Artist - Title" — excluding album rips, the dominant share format for popular music (`trackInfoFromFilename` uses basename only).
- Timed-out downloads are retried with the *same* file forever: timeouts never enter rejection memory and ranking is deterministic (search → 30min timeout → identical re-search loop).
- Source selection ignores uploader quality (`hasFreeUploadSlot`, `queueLength`, `uploadSpeed` are discarded when flattening slskd responses).
- Searches are globally serialized (5s mutex delay + ~15s slskd completion + 4s dead stabilization), ~20s–2.5min per track.
- Completion detection is filesystem polling (15–60s + 5s stability wait) even though a SignalR hub with COMPLETED/FAILED events already exists.

## Children

Ordered by impact; bg48 and bg49 are the recall fixes, bg52/bg53 the speed fixes.

- [x] crate-sync-bg48 — Stop infinite retry loop on download timeout
- [x] crate-sync-bg49 — Full-path artist inference; empty artist is unknown, not mismatch
- [x] crate-sync-bg50 — Rank sources by uploader quality (slots, queue, speed)
- [x] crate-sync-bg51 — Multi-candidate download jobs (re-opens slskd-vqmi)
- [x] crate-sync-bg52 — Search throughput: concurrency, dead stabilization wait, strategy resume
- [x] crate-sync-bg53 — Real-time completion via SignalR + early queued-source switching
- [x] crate-sync-bg54 — Duration gate at ranking time
- [x] crate-sync-bg55 — Pipeline cleanups (dead batch path, row dedup, scanner guards)

## Testing requirement

Per CLAUDE.md: every bean that touches downloads/rejections DB state or file moves MUST ship with tests (happy path, edge cases, the exact data-loss scenario) before commit. Run `npx vitest run` before each commit.

## Field verification (2026-07-08, post-restart full-backlog run)

Baseline (2026-07-07 morning, pre-fixes): weeks of ~0 downloads, 400/400
recent searches returned 0 files, 3,908 failed rows, popular tracks
unreachable.

After the epic (single day of processing the whole backlog):
- 625 tracks done total; 533 completed within 24h; +291 on 2026-07-08.
- Search hit rate since restart: 264 with results vs 156 zero (63%),
  where the zero-tail is genuinely rare tracks.
- 112 stuck transfers rotated after ~5min instead of 30 (≈56h of stall
  time avoided in one day); 84 candidate rotations without re-search;
  only 18 full re-searches needed.
- failed rows converged 3,815 → 1,511 organically via the bg55 absorb
  logic (no manual cleanup).
- Tail: 139 wishlisted (mostly retry 1/5, up to 4 daily attempts left);
  16 gave up cleanly at the retry cap.

## Sequencing notes

- bg48 before bg51: candidate rotation only helps once bad candidates are actually excluded.
- bg50 and bg51 touch the same payload/ranking code — implement together or back-to-back.
- bg53 supersedes part of the scanner; keep the scanner as fallback (same pattern as webhook fallback in the multi-source epic).
