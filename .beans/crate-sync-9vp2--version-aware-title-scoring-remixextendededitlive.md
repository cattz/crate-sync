---
# crate-sync-9vp2
title: Version-aware title scoring (remix/extended/edit/live)
status: todo
type: feature
priority: normal
created_at: 2026-11-30T10:36:44Z
updated_at: 2026-11-30T10:36:44Z
---

From tq7s bench: production scores 1.0 for 'Jazzmin (Extended Mix)', 'Thousand Miles (Andres Campo Remix)', 'Debora (Live)' when Spotify asks for the plain version, because normalizeTitle/stripRemixSuffix drop the descriptor. Keep stripping for title similarity but parse version + remixer on both sides and apply a mismatch factor. Reference: research/match-bench/djparse.py (parse_title, version_factor); filename-only AP 0.711 -> 0.900 with identity unchanged. Must be validated with matcher:backtest (pipeline, with slskd duration) before shipping: duration may already catch part of it. See docs/artist-title-matching-libraries.md.
