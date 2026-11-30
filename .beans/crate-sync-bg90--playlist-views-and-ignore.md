---
# crate-sync-bg90
title: "Playlists: focused views (pinned, tags) and ignoring playlists"
status: draft
type: feature
priority: normal
created_at: 2026-11-29T00:00:00Z
updated_at: 2026-11-29T00:00:00Z
---

## Problem

The library holds 831 playlists (609 own, 220 followed; 23 pinned, 27 with
stored tags). Two things hurt:

1. **No way to say "leave this playlist alone".** On 2026-11-27 the hourly
   reconcile sweep re-queued 2,051 downloads for "Fruittuin van west" after
   its files were deleted on purpose. Removing the playlist row doesn't hold:
   `syncPlaylistsFromApi` upserts every playlist Spotify returns, so it comes
   back on the next playlist-list sync.
2. **The list is hard to focus.** `web/src/pages/Playlists.tsx` has
   ownership, source, single-tag and name/regex filters (kept in URL params),
   and pinned rows sort first, but there is no "pinned only", no multi-tag
   filter, and no saved view.

## Brainstorm (2026-11-29, nothing decided)

### A. Ignore a playlist
- `ignored` flag on the `playlists` row. The row stays as a tombstone, so the
  Spotify list sync recognises the playlist and doesn't resurrect it.
- Ignored means: hidden from the default list, skipped by bulk sync, by
  `wishlist_run` and by the reconcile sweep, and nothing new is queued for it.
- A "show ignored" filter to find and un-ignore them.
- Open: what ignoring does to work already queued (cancel queued searches and
  wishlist rows, or leave them). Files and Lexicon entries are never touched.
- Open: tracks shared with a non-ignored playlist must stay active.

### B. Active set instead of ignore list
- Invert it: only pinned playlists (or playlists with a given tag) take part
  in automated work (wishlist, reconcile, scheduled sync). Everything else is
  browse-only until synced by hand.
- With 23 pinned out of 831 this may match real use better than ignoring
  playlists one by one. Can coexist with A (ignore = also hidden).

### C. List filters
- Pinned-only toggle.
- Multi-tag filter (any / all), exclude-tag, untagged.
- Status filters: incomplete in Lexicon, sync error, stale, never synced.
- Hide followed playlists is already the default (`owner=own`).

### D. Saved views
- Named filter presets ("Gigs", "To finish", "Vado"), one of them the default
  when the page opens. The URL params already carry the whole filter state,
  so a view is a stored query string.

### E. Tags
- Only 27 playlists have stored tags; `tag_from_name` derives the rest from
  name segments. Tag filters need to work on the effective (derived) tags.
- Spotify folders would be the natural tag source but the official API
  doesn't expose them (`docs/spotify-folder-api.md`).

### F. Guard against mass re-queues (may be its own bean)
- Cap or hold a reconcile sweep that would re-queue more than N downloads for
  one playlist, and surface it for confirmation instead.

## Work

To be written once the brainstorm settles. Destructive paths (cancelling
queued work on ignore) need tests first, per CLAUDE.md.
