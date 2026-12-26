---
# crate-sync-bg92
title: "Do not place weak path-only validation passes"
status: completed
type: bug
priority: high
created_at: 2026-11-30T00:00:00Z
updated_at: 2026-11-30T00:00:00Z
---

## Problem

Post-download validation placed files in the library with verdict `suspect`
when the pass rested on the remote path alone (no tags, tags that disagree,
artist unknown, or a score within 0.1 of the threshold). The bg88 audio audit
(Chromaprint/AcoustID on the 2026-11-27 snapshot) fingerprinted 69 such
placements: 54 were another recording.

| Suspect reason (method `path`) | artist in path | wrong | right |
|---|---|---|---|
| tags disagree | no | 20 | 0 |
| no tags | no | 13 | 0 |
| tags disagree | yes | 10 | 5 |
| near threshold | either | 7 | 0 |
| artist unknown (tags present) | no | 4 | 3 |
| no tags | yes | 0 | 7 |

For comparison: `passed:path` 4 wrong of 261, `passed:tags` 2 wrong of 550.

## Change

`DownloadService.verifyDownload` fails a suspect pass whose method is `path`
("Weak evidence, not placed: ..."), which records a rejection and lets the
next candidate be tried. One group is still placed as suspect: an untagged
file whose path names the artist (0 wrong of 7).

On the audited set: 54 wrong placements avoided, 8 right files lost. Agreed
bar for rules that only decide what reaches the library: at least 1 wrong
avoided per right file lost.

## Limits

- Small sample, not split tune/holdout; the per-reason table is where the one
  exception comes from, so that exception is the part most likely to be
  overfitted.
- Measured from stored verdict reasons, not by replaying `verifyDownload`
  (the pure `verify()` extraction in bg88 is still open).
- 42 of the 61 audio contradictions are "same title, other artist", which can
  be an unknown alias.
- Local sources (`acquisition-service.ts`) keep the old suspect rules; no
  audio evidence was collected for them.
- Files already placed are untouched. "Verify Library" with scope `suspect`
  re-judges them: they now come out `failed` and land on the Review page.

## Work

- [x] Rule + tests (`download-service.test.ts`)
- [x] `docs/matching-changelog.md`, CHANGELOG, README
- [ ] Observed: fill in from the next snapshot
