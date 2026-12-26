---
# crate-sync-bg88
title: "Backtestable matching: replay strategies on frozen past data"
status: in-progress
type: feature
priority: high
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
---

## Problem

Every matcher fix so far (bg49 → bg79) was judged by shipping it and watching
live traffic for days. `matcher:eval` does not close that gap:

- it replays one (expected, candidate) pair through the scorer, not the
  pipeline decision (ranking among competing files, validation, retries), so
  it cannot say how many wrong files a change would have downloaded;
- it re-implements the decision instead of calling production code (skips the
  near-miss title floor and the validation duration check);
- its truth is mostly the verifier's own verdicts (~120 human labels of ~16k);
- labels lack evidence new strategies need (slskd `length` on 204 of 9,228).

Goal: no strategy change needs new ingestion to be judged.

## Design

- **Frozen snapshot** (`data/backtest/<yyyymmdd>/`): copies of the app DB and
  of slskd's `search.db` (24 h retention — cut snapshots regularly), plus the
  derived `tracks.jsonl`, `searches.jsonl`, `truth.jsonl`, `manifest.json`.
- **Truth tiers**: gold (human, fingerprint/ISRC), silver (tag contradiction,
  measured duration, tag-verified placement), bronze (score verdicts, excluded
  by default as circular). Truth propagates to byte-identical files.
- **Strategies are options to production code**: `rankSearchFiles`
  (`src/matching/ranking.ts`) is the pure ranking decision; production and the
  simulator both call it.
- **Simulator** walks each track's ranked files in production order and counts
  wrong downloads, judged files still ranked, solved tracks, and how much the
  corpus cannot judge. Flips against a baseline are written per run.
- **Guards**: 70/30 tune/holdout split by track id; unjudged share always
  reported; deterministic for a given snapshot + SHA + config.

## Work

- [x] Snapshot 2026-11-27: app DB, today's slskd searches, April 2026 slskd backup
- [x] `rankSearchFiles` extracted; `DownloadService.rankResults` delegates (no behaviour change)
- [x] Corpus + truth builders, simulator, retry-budget replay, tests
- [x] `mise run backtest:snapshot`, `mise run matcher:backtest` (`--list`, `--policy`, `--split`, `--tiers`, `--source`)
- [x] Judged-file history as a second, low-fidelity episode source (paths only), reported apart from full search responses
- [x] Evidence cache builder (`mise run backtest:evidence` → `files.jsonl`): tags, measured duration, Chromaprint, AcoustID, MusicBrainz ISRCs; resumable; `audioProof()` verdict
- [x] Evidence builder run over the files on disk (3,962 cached on the first pass, 445 failed lookups retried); files linked to (track, file) pairs
- [x] Audio truth merged into the backtest (`audioTruth`: ISRC = gold good, title+artist contradiction = gold bad, same title/other artist = silver bad, strings agree = silver good); `--audit` cross-tabs pipeline verdicts against it
- [x] Fingerprint string verdict extracted as pure `judgeRecordingsByStrings` (live behaviour unchanged)
- [ ] Pure `verify()` extracted from `verifyDownload`; wrong-placement metric per validation strategy
- [ ] Ongoing capture of search responses (or a scheduled snapshot) so the corpus grows
- [ ] Retire the divergent decision logic in `src/matching/eval.ts`
- [ ] Make the backtest delta the gate in `docs/matching-changelog.md`

## First results (snapshot 20261127, gold+silver truth)

Calibration: replaying pre-bg79 ranking picks 9,458 of the 9,462 known-bad
files in history and 746 of 814 in full search responses, i.e. the simulator
reproduces what really happened.

| Source | Strategy | Bad files ranked | Good files ranked |
|---|---|---|---|
| history (1,057 tracks) | baseline | 778 / 9,462 | 591 / 600 |
| history | duration-gate-10s | 574 | 591 |
| full searches (114 tracks) | baseline | 71 / 814 | 22 / 22 |
| full searches | duration-gate-10s | 33 | 21 |
| full searches | duration-gate-5s | 18 | 21 |

Retry-budget replay (`--policy`, 581 tracks, 12,007 validation rejections):
budget 10 avoids 8,677 downloads (72%) and shelves 240 tracks, 66 of which
were in reality placed later; budget 20: 6,676 (56%), 180 shelved, 56 placed later.

Limit: on full search responses 96% of walked steps are unjudged (competing
files that were never downloaded), so "wrong downloads" there is a floor.

## Audio audit (2026-11-27 evening, 1,689 linked files, 1,450 with an audio verdict)

- Placed files the audio contradicts: 54 (47 of them had been placed as
  `suspect` on a path match, 7 as `passed`). 12 + 2 + 1 are gold
  contradictions (title and artist both differ), the rest same title under
  another artist.
- Rejections the audio agrees with: 621 of 669 judged.
- Rejections the audio disputes: 48 (23 tag contradictions and 9 score
  rejections where the identified recording matches title and artist; 8 tag
  contradictions where the audio carries the expected ISRC). Not yet examined:
  could be wrong links, Spotify re-uploads sharing an ISRC, or good files
  wrongly rejected.
- Silver "good" from agreeing strings includes other versions of the same
  song: with gold-only truth the duration gates drop 0 of 25 known-good files
  in full searches, with gold+silver 17 of 77. Judge duration strategies on
  `--tiers gold`.

## Related

bg58 (eval harness), bg80 (rejections into the corpus), bg81–bg87 (candidate
strategies to run through this), bg87 (hand labels: a gold source).
