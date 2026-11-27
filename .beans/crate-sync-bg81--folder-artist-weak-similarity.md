---
# crate-sync-bg81
title: "Folder names loosely similar to the artist clear the 0.3 artist gate"
status: todo
type: bug
priority: normal
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
---

## Problem

After bg79, 402 search-time (`soulseek`) false-positive labels are still
accepted by ranking as `string-collision` (plus 152 remix-strip, 127 dj-strip,
44 duration-conflict). `trackInfoCandidatesFromFilename` proposes parent and
grandparent folders as the artist, and the soulseek artist gate only rejects
below 0.3 similarity, so an unrelated folder name can pass: folder `Various`
vs expected `SAARLOOS` scores 0.5, and `Music\Various\01 - Changes.flac` is
ranked at 0.67.

## Work

- [ ] `mise run matcher:eval` before; break the 402 down by which candidate
      shape won (grandparent / parent / "Artist - Album" split).
- [ ] Options to measure: a higher artist floor for folder-derived artists
      than for basename artists; treat placeholder folders (Various, VA,
      Compilations, Music, complete…) as unknown, which bg79 then vetoes
      without path evidence; require token overlap rather than raw similarity.
- [ ] Watch recall on the 882 verified-good search-time labels.
- [ ] Tests + `docs/matching-changelog.md` entry + eval delta.

Related follow-up from bg79: a duration-corroborated exception for
artist-less compilation rips needs slskd `length` stored on labels first.
