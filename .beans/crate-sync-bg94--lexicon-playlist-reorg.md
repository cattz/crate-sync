---
# crate-sync-bg94
title: "Reorganise the Lexicon playlist tree by purpose"
status: completed
type: chore
priority: medium
created_at: 2026-12-04T00:00:00Z
updated_at: 2026-12-04T00:00:00Z
---

## Goal

Lexicon-only reorganisation (Spotify names untouched) into five top-level
folders: `Spotify/` (crate-sync copies), `Smart/`, `Sets/`, `Sessions/`,
`Utils/`. Delete empty and stale lists, resolve duplicate names. Needs bg93's
id links so copies can be moved freely. Supersedes bg74's playlist phase.

## Tooling

`scripts/lexicon-tidy/`:
- `playlist-plan.ts` — pure planner: simulates actions on the tree, refuses
  unsafe ones, returns concrete operations.
- `playlist-spec.ts` — the target layout as rules + explicit ids.
- `playlists.ts` — runner: dry-run preview (before/after tree) by default,
  `--execute` applies.

Guards: never rename or delete a linked copy; delete a plain playlist only
when it has 0 tracks (or the exact count listed); smartlists only when listed;
folders only when empty (a Lexicon folder delete is recursive — verified by
probe), re-checked live just before each delete; smartlist rules compared
before/after each smartlist move (abort on change).

## API probe (2026-12-04, throwaway playlists, cleaned up)

- `POST /playlist` accepts `type` ("1" folder) and `parentId`; returns `{id}`.
- `PATCH /playlist {id,parentId}` moves playlists and folders (with contents).
- `PATCH /playlist {id,name}` renames.
- `DELETE /playlists {ids}` on a folder deletes everything inside it.
- Creating a smartlist needs a `smartlist` body; moving an existing
  smartlist was not probed (runner checks rules after each move).

## Result (2026-12-04)

- Linked two copies renamed on Spotify first: #210 → `DJP/26/SL/Indie`
  (3/3 tracks in common), #62 → `DJP/25/Genre/XX/Jazz/Funk/Soul` (44/45).
  44 links in total.
- `--execute`: 118 operations, all ok; 204 → 160 nodes; ROOT holds only
  the five folders. 52 snapshot ids gone: empties, the two `Duplicate
  Tracks` reports (45/100), `Prueba`, root `Missing`, emptied folders.
- Verified against `data/tmp/lexicon-audit-20261204/playlist-tree.json`:
  no surviving playlist lost tracks, no smartlist rules changed, all 44
  links resolve to plain playlists. (`Vado Permanente - Everything` grew
  284 → 1356 from a crate-sync push before the run.)
- Left: `90s Hits - Best of the 90s` twice (the Joyce50 set and a 5-track
  orphan); crate-sync's copy has a trailing space, links to neither.
  `Spotify/_Orphaned` (6 lists) to review by hand.
- Follow-up idea: new pushes land at `Spotify/` top level, not in the
  `DJP/…` groups; move them by hand or teach `createPlaylist` the groups.
