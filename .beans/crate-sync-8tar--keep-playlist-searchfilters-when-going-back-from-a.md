---
# crate-sync-8tar
title: Keep playlist search/filters when going back from a playlist
status: completed
type: feature
priority: normal
created_at: 2026-12-04T13:39:00Z
updated_at: 2026-12-08T14:01:55Z
---

Opening a playlist from the Playlists list and going back loses the active search, filters and sort.

The list already keeps that state in URL search params (web/src/pages/Playlists.tsx ~L645, useSearchParams), but every way back drops them:
- '← Playlists' link in PlaylistDetail.tsx:326 is a plain <Link to="/playlists">
- after deleting a playlist, PlaylistDetail.tsx:707 navigate("/playlists")
- sidebar NavLink to="/playlists" in App.tsx:179

Options: pass the list's query string in Link state when opening a playlist (Playlists.tsx:905) and use it for the back link; or remember the last list query (sessionStorage) and restore it when /playlists opens with no params. Browser Back already works, since the params are in the URL. Decide whether the sidebar link should restore filters too.

## Decision 2026-12-04

Sidebar "Playlists" link keeps opening a clean list for now; only the in-page back link (and the post-delete redirect) should restore filters.

## Resolution 2026-12-08

The list remembers its query string (sessionStorage, `web/src/hooks/playlistsListQuery.ts`) every time it renders; the "← Playlists" link and the post-delete redirect go to `/playlists?<that query>`. Remembering at the list, not passing it through Link state, keeps working after detours (playlist → track → back to playlist). Sidebar link unchanged. e2e: `e2e/tests/playlists-back.e2e.ts`.
