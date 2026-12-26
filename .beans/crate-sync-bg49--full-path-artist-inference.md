---
# crate-sync-bg49
title: Full-path artist inference; empty artist is unknown, not mismatch
status: completed
type: bug
priority: critical
created_at: 2026-07-07T00:00:00Z
updated_at: 2026-07-07T00:00:00Z
---

Epic: crate-sync-epic-download-pipeline-overhaul

## Problem

Album rips — the dominant share format for popular music — are systematically rejected. A file like `@@user\Music\Daft Punk\Discovery\01 One More Time.flac` parses to artist `""` because only the basename is used and it lacks an `" - "` separator. Empty artist scores 0 in `artistSimilarity`, below the `artistRejectThreshold: 0.3` gate, so every such file is dropped before ranking ("rejected by artist mismatch" in diagnostics). The artist/album info sitting in the directory path is thrown away. The same gate fires again in post-download validation for untagged files.

## Current behavior

- `download-service.ts:82-97` — `trackInfoFromFilename` uses `basename()` only; no-dash filenames → `{ title, artist: "" }`.
- `fuzzy.ts:181-186` — artist gate drops candidates with artScore < 0.3; empty artist always scores 0.
- `download-service.ts:594-598` — validation builds a filename-derived candidate the same way, so untagged album rips also fail validation after a successful download.
- Bonus bug: the leading-track-number strip regex eats numeric artists — "50 Cent - In Da Club" → artist "Cent" (`download-service.ts:85`).

## Expected behavior

- Parse the full remote path: use parent directory segments as artist/album candidates (slsk-batchdl does this). Typical layouts: `Artist/Album/01 Title.ext`, `Artist - Album/01 - Title.ext`.
- When no artist can be parsed, check whether normalized artist tokens appear anywhere in the full path; if yes, treat artist as matched; if genuinely unknown, score artist as *uncertain* (e.g. 0.5, like missing duration) instead of 0 — do not hard-gate.
- Only strip leading digits when they look like a track number (e.g. followed by separator AND the remainder still parses), so numeric artists survive.
- Apply the same path-aware parsing in post-download validation.

## Key files

- `src/services/download-service.ts` — `trackInfoFromFilename`, `rankResults`, `validateDownload`
- `src/matching/fuzzy.ts` — artist gate handling of empty/unknown artist
- `src/search/query-builder.ts` — no change expected, but verify title-only strategy interacts sanely

## Tests (required)

- `Artist/Album/01 Title.flac` ranks and validates for matching track.
- `01 - Title.mp3` with artist only in folder name passes the gate.
- Wrong-artist file still rejected (gate keeps working when artist IS parseable).
- "50 Cent - In Da Club.mp3" parses artist "50 Cent".
- Untagged downloaded file with artist in path passes moderate validation.

## Outcome (2026-07-07)

Implemented. New `trackInfoCandidatesFromFilename()` in download-service
builds candidates from the full remote path (basename split, grandparent/
parent dirs, "Artist - Album" folder split, unknown-artist fallback);
`rankResults` and `validateDownload` take the best-scoring candidate.
Only the number-STRIPPED basename decides whether the filename carries an
artist, so "01 - Title" doesn't parse artist "01" while numeric artists
("50 Cent", "113") survive via the raw-split candidate. In fuzzy.ts an
empty artist on one side now scores 0.5 (uncertain) and skips the reject
gate; both-known mismatches still gate. All bean-required tests added
(8 in download-service, 3 in fuzzy); suite at 553 passing.
