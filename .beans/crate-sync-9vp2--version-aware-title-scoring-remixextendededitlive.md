---
# crate-sync-9vp2
title: Version-aware title scoring (remix/extended/edit/live)
status: completed
type: feature
priority: normal
created_at: 2026-11-30T10:36:44Z
updated_at: 2026-11-30T13:37:56Z
---

From tq7s bench: production scores 1.0 for 'Jazzmin (Extended Mix)', 'Thousand Miles (Andres Campo Remix)', 'Debora (Live)' when Spotify asks for the plain version, because normalizeTitle/stripRemixSuffix drop the descriptor. Keep stripping for title similarity but parse version + remixer on both sides and apply a mismatch factor. Reference: research/match-bench/djparse.py (parse_title, version_factor); filename-only AP 0.711 -> 0.900 with identity unchanged. Must be validated with matcher:backtest (pipeline, with slskd duration) before shipping: duration may already catch part of it. See docs/artist-title-matching-libraries.md.



## Backtest result (2026-11-30): do not enable

- Implemented as opt-in `versionAware` (src/matching/version.ts, TS port of djparse.py) + backtest strategies version-aware, version-aware+duration-gate-10s.
- matcher:backtest gold+silver, holdout: wrong downloads 184 -> 184 (history), 17 -> 17 (full); tune 455 -> 453, 34 -> 33. On all episodes 17 of 1478 change (7 better, 1 worse; 3 of the better were karaoke playlist entries, now left alone to respect bg85).
- Why the bench AP gain does not carry over: production has no minimum score, it downloads every match >= 0.3 in rank order. A version penalty only helps when it puts a bad cut behind a good one in the same response, which is rare; the bench AP measured separation against one global threshold.
- With a minimum score gate the version factor still does not move the frontier: baseline at 0.65 beats version-aware at any threshold for the same solved count (holdout history: baseline 0.65 = 36 wrong / 279 solved, version-aware 0.6 = 104 / 279). Follow-up for the gate itself: see the min-score bean.
- Edge cases seen: remixer credited as artist (Pigeonhed/Lo Fidelity Allstars), 'X Mix - Edit' Spotify titles, DJ re-edits ('Danny Krivit Edit') read as radio edits.



Follow-up (2026-11-30): good labels checked, only 16 of 600 name another version and nearly all are ISRC-confirmed, so labels are not hiding a gain. 160 of 639 wrong downloads are version mismatches, mostly with no right version in the results: per-track decision, filed as draft crate-sync-iva7.
