---
# crate-sync-bg57
title: "Download verification: score persistence, verify job, fingerprinting"
status: completed
type: task
priority: high
created_at: 2026-07-08T00:00:00Z
updated_at: 2026-07-08T00:00:00Z
---

Epic: crate-sync-epic-matching-improvements

## Problem

Downloads that pass `validateDownload` flip to `done` and are never questioned
again. Validation re-uses the matcher that made the pick (correlated errors, no
independent evidence), moderate mode passes at `score > 0.5` even when the artist
is unknown and duration is missing, and the passing score/margin is discarded —
so bad auto-assigned matches accumulate silently in playlist folders.

## Scope

### 1. Persist validation evidence (do first — bg58 depends on it) — DONE 2026-07-08

- New columns on `downloads`: `verifyStatus` (`passed | suspect | failed`),
  `verifyScore`, `verifyMethod` (`tags | path | fingerprint | manual`),
  `verifiedAt`, plus a JSON `verifyDetail` with the sub-score breakdown
  (title/artist/album/duration), the winning candidate (tags vs path-derived),
  and the threshold used.
- `validateDownload` (`src/services/download-service.ts:460`) returns this
  verdict object instead of a bare boolean; all call sites
  (`download.ts`, `download-scan.ts`, `transfer-event.ts`, `validate.ts`,
  `webhooks.ts`) persist it on the download row.
- Downloads that pass within a margin of the threshold (e.g. score < threshold
  + 0.1), or whose winning candidate had an unknown artist, are marked
  `suspect` — still placed (behavior unchanged), but queued for verification.

### 2. `library_verify` job (manual trigger + optional schedule) — DONE 2026-07-08

- New job type `library_verify`: walks `downloads` with `status = done`
  (filterable by playlist / by `verifyStatus IS NULL` / by suspect), re-runs
  validation against the track's current Spotify metadata with current matcher
  rules, and records fresh verdicts.
- Failures and suspects route into the existing review flow: create a `matches`
  row (`sourceType: soulseek`-style pair, `method: placed`, `status: pending`)
  so the review UI presents file vs Spotify track side by side.
- On user rejection: record the false match (bg58 hook), then re-queue the track
  through the normal search path — `origin: review_rejected` on `downloads`
  already models this.
- **NEVER auto-delete or auto-move existing files.** The job only writes
  verdicts and review rows; file removal happens through the existing reviewed
  rejection flow.
- API endpoint + button (Downloads page bulk toolbar, per design rules — no
  per-row buttons).

### 3. Independent verification via audio fingerprinting — DONE 2026-07-08

The "every downloaded song corresponds to a Spotify track" guarantee — evidence
from audio content, not uploader-typed strings:

- `fpcalc` (Chromaprint) → AcoustID lookup → MusicBrainz recording; compare to
  the Spotify track by **ISRC** first (we store it; the dedup path already uses
  it), falling back to MB artist/title fuzzy compare.
- Verdict mapping: fingerprint confirms → `passed` (`verifyMethod: fingerprint`);
  fingerprint confidently identifies a *different* recording → `failed` → review;
  no AcoustID result (coverage gaps, DJ edits) → keep string verdict, remains
  `suspect`-eligible. A fingerprint mismatch is a review item, never an
  auto-delete.
- Config: `verification.acoustidApiKey`, `verification.fpcalcPath` (default
  `fpcalc` on PATH), `verification.enabled` — degrade gracefully to string-only
  verification when unset. Rate-limit AcoustID calls (~3/s) inside the job.
- Wire into `library_verify` and optionally post-download for `suspect` rows.

## Key files

- `src/services/download-service.ts` — `validateDownload` verdict object
- `src/services/acquisition-service.ts` — `validateFile` (same change for local sources)
- `src/db/schema.ts` + migration — verify columns
- `src/jobs/handlers/` — new `library-verify.ts`; job type enum in schema
- `src/services/review-service.ts` — routing verify failures to review
- `src/config.ts` — `verification` section
- New `src/services/fingerprint-service.ts` — fpcalc + AcoustID client

## Tests

- Verdict persistence: pass/suspect/fail each land on the download row with
  breakdown; margin and unknown-artist rules produce `suspect`.
- Verify job: creates review rows for failures, touches no files (assert
  filesystem untouched — the data-loss scenario), skips already-verified rows,
  is idempotent on re-run.
- Rejection flow: rejecting a verify-review re-queues via `review_rejected` and
  records the bg58 false-match entry.
- Fingerprint service: mocked fpcalc/AcoustID — confirm/contradict/no-result
  verdict mapping; missing binary or API key degrades to string-only.
