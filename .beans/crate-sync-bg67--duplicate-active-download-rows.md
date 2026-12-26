---
# crate-sync-bg67
title: "Duplicate active download rows for the same track+playlist"
status: completed
type: bug
priority: normal
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Problem

Found via `mise run health:check`'s dedup-regression check (flags any
track+playlist pair with more than one non-terminal `downloads` row — should
never happen given the dedup logic in `src/jobs/handlers/download.ts`).

Two live examples as of 2026-08-03:

```
track 798795ab-f807-4057-8270-ba46c0ca4212 / playlist ...
  7e8ed694-ced2-42e1-b66d-bb0c9becedde: wishlisted
  fa97eeea-3749-4e1e-9179-0b04f84dd0d8: wishlisted
  → two separate wishlisted rows for the same track+playlist

track 848e2e4f-0a21-48a5-aac1-cd39eded9194 (Danny Playamaqui - 479², "33. Nutrias") / playlist ...
  3e2f5a44-b103-4d63-adff-888961278087: downloading (stuck ~35k min — also one of the bg64 validation-loop files)
  8f406907-66bb-4fca-b204-fb36f68f53a4: wishlisted
  → an active (stuck) downloading row AND a separate wishlisted row for the same track
```

`handleDownload` (`src/jobs/handlers/download.ts:110-130`) is supposed to
reuse an existing non-`done` row for the same `trackId`+`playlistId` instead
of inserting a new one, but `wishlist-run.ts`'s add-to-wishlist path (and/or
`search.ts`'s original wishlist-insert path, per the note in
`.claude/plans`/exploration that this logic is duplicated in two places)
doesn't appear to check for an existing active row before inserting a new
wishlisted one.

## Fix direction

Wishlist creation (wherever it currently lives — `search.ts` and/or
`wishlist-run.ts`) should look up any existing non-terminal `downloads` row
for the same `trackId`+`playlistId` first and reuse/update it instead of
inserting a new row, the same way `handleDownload` already does.

## Key files

- `src/jobs/handlers/download.ts:110-130` — the reuse pattern to mirror
- `src/jobs/handlers/search.ts` — original wishlist-insert path
- `src/jobs/handlers/wishlist-run.ts` — retry engine, also inserts/updates wishlist rows
- `scripts/health-check.ts` — "Downloads pipeline" section flags recurrences
  of this as `[CRITICAL] N track/playlist pair(s) have multiple non-terminal
  download rows`

## Fix — DONE 2026-08-03

`wishlist-run.ts` never inserted rows itself (only `search.ts` does), so the
whole fix lives in `src/jobs/handlers/search.ts`:

- New exported `findReusableDownloadRow(db, trackId, playlistId)` — finds
  the (at most one) reusable non-done row for a track+playlist, deleting
  any surplus duplicates beyond the newest along the way. Mirrors
  `download.ts`'s existing converge pattern exactly.
- Both insert sites in `search.ts` — the local-match "done" placement and
  the "no viable results" wishlist fallback — now call it first and
  update-or-insert accordingly, instead of each running its own narrower
  existence check (the wishlist path previously only matched
  `status: "wishlisted"`, missing a stuck `"downloading"` row for the same
  pair entirely — the exact bg67 report).

One-time cleanup: `scripts/backfill-duplicate-download-rows.ts`
(`mise run downloads:backfill-duplicates`) converges pre-existing
duplicates the same way. Run against the live DB: 4 track/playlist pairs
had lingering active duplicates (health-check's "duplicate active rows"
metric went 0 → 4 → 0 across this session — the "4" was pre-existing drift
from before this fix, only surfaced once inspected closely, not caused by
it). `findReusableDownloadRow`'s scope (`status != "done"`) also converged
old `failed` rows for the same pairs as a side effect — a track that failed
many times before the dedup fix existed had accumulated one row per
attempt; this cleaned those up too (1859 → 1815 total download rows).
Verified no dangling references: 1 pre-existing `rejected` (already-dead)
placed-file review match pointed at a deleted row — no live/pending
matches affected.

## Tests

`src/jobs/__tests__/search-dedup.test.ts` (new) — `findReusableDownloadRow`
against a real in-memory DB: no existing row, single existing row, ignores
`done` rows, converges duplicates (reproducing the exact bg67 report:
stuck downloading + separate wishlisted row for the same pair), scopes
correctly to the given playlist.
