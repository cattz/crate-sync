---
# crate-sync-bg62
title: "Playlists page: In Lexicon column"
status: completed
type: task
priority: low
created_at: 2026-07-13T00:00:00Z
updated_at: 2026-07-13T00:00:00Z
---

## Request

Show, per playlist, how many tracks are already synced with Lexicon.

## Done — 2026-07-13

- `GET /api/playlists` returns `inLexicon`: distinct playlist tracks with a
  confirmed spotify→lexicon match (one grouped join, same pattern as the
  existing per-playlist stats query).
- Playlists table gets a sortable "In Lexicon" column (`n/total`, green when
  complete, percent in tooltip, `—` for empty playlists). Sorting uses the
  completeness *ratio* (least-synced first when ascending), tie-broken by
  absolute count; empty playlists sort as fully synced.
- New 85px column; existing column widths untouched per design rules.

## Key files

- `src/api/routes/playlists.ts` — inLexicon count
- `web/src/pages/Playlists.tsx`, `web/src/api/client.ts` — column + sort
