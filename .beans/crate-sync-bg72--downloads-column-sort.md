---
# crate-sync-bg72
title: "Add sorting by column header to Downloads screen"
status: completed
type: task
priority: normal
created_at: 2026-08-03T00:00:00Z
updated_at: 2026-08-03T00:00:00Z
---

## Description

The Downloads page table (`web/src/pages/Downloads.tsx`) has no sorting at
all — plain `<th>` headers (Track, Status, Origin, File, Error, Completed,
Actions), no click handlers, no sort state. Rows render in whatever order
the API returns them.

Add click-to-sort column headers, same pattern already used on the
Playlists page (`web/src/pages/Playlists.tsx`): a shared `SortHeader`
component, `sortKey`/`sortDir` state persisted in the URL via
`useSearchParams` (so sort survives navigation/reload and is shareable),
click toggles direction on the active column and resets to a sensible
default direction on a new column.

Sortable columns to start with: Status, Origin, Completed (date) — Track
(title/artist) and File (path) are reasonable string-sort candidates too.
Confirm with design-rules/DESIGN.md conventions (table-layout: fixed +
colgroup already in place, don't change column widths while doing this).

## Key files

- `web/src/pages/Downloads.tsx` — the table, lines ~318-335 for the current
  `<thead>`
- `web/src/pages/Playlists.tsx` — reference implementation: `SortHeader`
  component (~line 55), `SortKey` type (~line 13), `useSearchParams`-backed
  sort state (~line 624-673), comparator switch (~line 728-748)

## Fix — DONE 2026-08-03

- Extracted `SortHeader` (and its `SortDir` type) out of `Playlists.tsx`
  into a shared `web/src/components/SortHeader.tsx` — generic over the
  page's own `SortKey` union so no casting is needed — and updated
  `Playlists.tsx` to import it instead of defining its own copy. Second use
  of the exact same pattern, so extracting now (not earlier) matches the
  "extract on the second use" guidance.
- `Downloads.tsx`: Track, Status, Origin, File, and Completed are now
  click-to-sort (Error and Actions have no natural sort key, left plain).
  `sortKey`/`sortDir` persist in the URL (`?sort=&dir=`), same as
  Playlists. Deliberately **no default active sort** — the table starts in
  natural (API) order same as before; sorting is opt-in via a header click,
  since the bean only asked to add the capability, not change today's
  default order. Comparators: `localeCompare` on artist+title / status /
  origin / file path; numeric on `completedAt` (`null` sorts as 0 —
  not-yet-completed rows cluster at the ascending end).
- Filtering + sorting are combined into one `useMemo` (previously
  `visibleDownloads` was recomputed unmemoized on every render, including
  every SSE download-progress tick — now only recomputes when the
  downloads data, verify filter, or sort actually change).

## Verified

Typecheck clean (`web/`, same 2 pre-existing unrelated errors in
`Logs.tsx`/`PlaylistDetail.tsx`). Backend suite: 784/784 passing (unrelated
to this frontend-only change, run as a full-repo sanity check). Manually
exercised in a real browser against live data (Chrome extension): clicked
Status (asc → shows `done` rows first alphabetically, desc → `wishlisted`
first, correct), Track (alphabetical by artist), and Completed (nulls
cluster at the ascending end) — indicator arrow and URL param both updated
correctly on each click and toggle.
