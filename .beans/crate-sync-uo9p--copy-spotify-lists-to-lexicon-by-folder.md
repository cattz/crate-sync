---
# crate-sync-uo9p
title: Copy Spotify lists to Lexicon by folder
status: todo
type: feature
priority: normal
created_at: 2026-12-27T18:41:25Z
updated_at: 2026-12-27T18:41:25Z
---

## Goal

Which lists are copied to Lexicon is decided by folder, with a per-list
override in crate-sync (agreed in crate-sync-cc2p).

- Copied: `DJP/<Genre>/…`, `DJP/Theme/…`, `DJP/Venue/…`, `DJP/Gig/…`
- Not copied: `Liked`, `Inbox`, `Inspiration`, `Archive`, anything outside `DJP/`

Accepted trade-off: a list in a copied folder starts downloading without being
asked. Genre lists may have no tempo level (`DJP/Jazz`).

## Work

- [ ] Folder rule plus per-list override
- [ ] Preview of what would start or stop being copied, before enabling it
- [ ] A list that leaves the rule keeps its Lexicon copy; nothing is deleted
- [ ] Tests for the rule, the override and archived lists
