---
# crate-sync-iva7
title: 'Version mismatch: ask before downloading'
status: draft
type: feature
priority: low
created_at: 2026-11-30T13:37:51Z
updated_at: 2026-11-30T13:37:51Z
---

From 9vp2: 160 of 639 wrong downloads (backtest history) are another version than the playlist asks (remix for original, studio for acoustic/live, extended for plain). Reordering by version avoids only 9: usually the wrong version is the only result. Whether to take it is a per-track call (user, 2026-11-30: 'caso por caso'). Idea: when the best candidate's version differs from the requested one (version.ts parseVersion/versionFactor < 1, excluding safe pairs like generic 'mix'), park it in Review instead of downloading, showing both versions; the user accepts or the track stays wishlisted. Mind the 16 good labels that name another version but are the right recording (ISRC match: Spotify titles omit 'X remix', DJ-pool 'Clean Radio Edit'), so it must be a question, not a reject. Needs a workflow decision first.
