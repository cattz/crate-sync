---
# crate-sync-epic-matching-improvements
title: "Matching improvements: verification, learning loop, normalization"
status: in-progress
type: epic
priority: high
created_at: 2026-07-08T00:00:00Z
updated_at: 2026-07-08T00:00:00Z
---

## Purpose

Too many downloaded files are bad matches for their Spotify track, and they were
assigned automatically with no second check and no audit trail. Root causes
identified in the 2026-07-08 matching review:

- **Validation is not independent evidence**: `validateDownload`
  (`src/services/download-service.ts`) re-runs the *same* fuzzy matcher with the
  *same* normalization that made the pick — if remix-stripping caused the wrong
  ranking, validation repeats the identical mistake and passes it.
- **Moderate mode is permissive**: threshold is `score > 0.5`; an untagged file
  scores artist as 0.5 "uncertain", and files with no duration metadata skip the
  30s duration gate entirely — a title-only resemblance can clear the bar.
- **No audit trail**: the validation score, which candidate source passed
  (tags vs path), and the margin are thrown away once a download flips to `done` —
  nothing marks "this one barely passed", nothing to re-inspect later.
- **No learning loop**: manual rejections store only a reason string in
  `rejections`; there is no labeled false-match corpus (called for in the project
  design notes) and no way to measure whether a matcher change helps or hurts on
  real failure data.
- **Normalization is thinner than the state of the art**: see the Lexicon research
  in `docs/lexicon-matching.md` — phrase-level version-descriptor stripping and
  artist tokenization are the proven gaps (bg56).

## Goal

Every downloaded file demonstrably corresponds to its Spotify track — verified by
independent evidence where possible (audio fingerprint → ISRC), flagged as suspect
otherwise — and every confirmed false positive becomes training data that measurably
improves the matcher.

## Children

- [x] crate-sync-bg56 — Lexicon-inspired normalization and artist tokenization
- [ ] crate-sync-bg57 — Download verification: score persistence (part 1 done), verify job, fingerprinting
- [x] crate-sync-bg58 — False-match corpus and matcher eval harness

## Sequencing

Dependency order across beans (parts, not whole beans):

1. **bg57 part 1** (persist validation scores/verdicts) — everything else reads
   this data.
2. **bg58 part 1** (labeled false-match corpus) — rejections must capture features
   from day one so the corpus grows while the rest is built.
3. **bg57 parts 2–3** (verify job, fingerprinting) — generates review verdicts that
   feed the corpus.
4. **bg58 part 2** (eval harness) — only useful once the corpus has entries.
5. **bg56** (normalization/tokenization) — can start any time, but every change
   must be measured against the eval harness once it exists.

## Testing requirement

Per CLAUDE.md: the verify job routes to review — it must NEVER auto-delete or
auto-move existing library files. Every bean touching downloads/matches/rejections
DB state ships with tests (happy path, edge cases, the exact data-loss scenario)
before commit. Run `npx vitest run` before each commit.
