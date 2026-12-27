---
# crate-sync-016h
title: Yearly freeze of running lists into DJP/Archive
status: todo
type: feature
priority: normal
created_at: 2026-12-27T18:41:25Z
updated_at: 2026-12-27T18:41:25Z
blocked_by:
    - crate-sync-2fnb
---

## Goal

Once a year, copy the tracks added to each running list that year into
`DJP/Archive/YY/…` on Spotify (agreed in crate-sync-cc2p). The running list
keeps its id, its tracks and its Lexicon link.

Needs the real Spotify date (crate-sync-2fnb). First needed for 2027: the archived
originals already cover 2026.

## Work

- [ ] Preview per list, then create as a separate step
- [ ] Running it twice must not duplicate archive lists or tracks
- [ ] Decide what to do with songs merged in that year (their date is the merge date)
- [ ] Tests first (writes to Spotify): happy path, nothing added that year,
      local tracks, null dates, archive list already exists
- [ ] Add the step to the runbook (crate-sync-2j90)
