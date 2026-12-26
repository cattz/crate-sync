---
# crate-sync-bg60
title: "Compact review UI: filters, sorting, richer audio badges"
status: completed
type: task
priority: medium
created_at: 2026-07-13T00:00:00Z
updated_at: 2026-07-13T00:00:00Z
---

Epic: crate-sync-epic-matching-improvements

## Problem

With library_verify + fingerprinting live (bg57), the review queue routinely
holds dozens of items (and a full-library sweep would add hundreds). The old
card layout spent three rows + a repeated header per item (~5 cards per
screen), had no way to narrow the queue, and hid ambiguous AcoustID
identifications behind a generic "audio: inconclusive" badge.

## Scope — DONE 2026-07-13

### 1. Compact cards

- Per-card header row removed; a single column-header strip renders once above
  the list, aligned via a shared `<colgroup>`.
- Badges + actions merged into a rowSpan-2 meta column beside the S/L
  comparison rows; paddings tightened. ~12 cards per screen (was ~5).
- Matcher sub-score breakdown moved from an inline text line to the score
  badge's tooltip.

### 2. Filter/sort toolbar

- Text search (title/artist, both sides), playlist select, type filter
  (sync match / near miss / placed file), audio verdict filter
  (contradicted / inconclusive / no fingerprint), sort (newest, oldest,
  score asc/desc, audio verdict first).
- State persists in URL search params (same idiom as PlaylistDetail).
- Bulk Confirm All / Reject All act on the *filtered* set and show its count.

### 3. Audio badge upgrades

- Contradicted: red badge with the identified recording inline (truncated,
  full detail in tooltip) — unchanged semantics from bg57.
- Inconclusive **with** a closest recording: gray `audio ~ artist — title`
  badge (was a bare "inconclusive") — the near-identification is often the
  decisive hint for the reviewer.
- Inconclusive without identification: gray `audio ?`.

## Addendum — 2026-07-13

Revalidate button in the hidden-matches notice (endpoint existed since the
dead-target filtering work; UI was missing): inline success/error feedback,
tooltip explaining what it does and doesn't resolve. Drive-by: Review page now
uses the shared `useReviewStats` hook — it previously queried under
`reviewStats` while mutations invalidate `review-stats`, so the notice never
refreshed after confirm/reject.

## Key files

- `web/src/pages/Review.tsx` — the whole change (frontend-only; the API
  already exposed `fingerprint` on pending review items).
- `web/src/api/client.ts`, `web/src/api/hooks.ts` — `revalidateMatches` +
  `useRevalidateMatches` (addendum).
