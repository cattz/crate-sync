---
# crate-sync-rt1u
title: Hourly wishlist run re-queues wishlisted search misses
status: completed
type: bug
priority: high
created_at: 2026-12-01T21:24:39Z
updated_at: 2026-12-01T21:26:26Z
---

wishlist_run step 2 re-queues every failed search/download job each hour, with no attempt limit. A search miss adds the track to the wishlist and then fails its job, so every miss was searched again hourly (the wishlist's own 24h retry bypassed) and, on the pre-e5pl server, inserted a new wishlisted row each time. Since iva7 wishlist_run runs hourly for stand-in work, so the loop never pauses. Live DB 2026-12-01: Spaceship: Earth 45 wishlisted rows / 38 search jobs, Do you like to go dancing? 29 / 35; 185 queued search jobs, 94 past max_attempts. The server was also still on pre-e5pl code (started 23:10, fix saved 23:15, tsx without watch).

Fix: search misses fail with an error ending in `WISHLISTED_MISS`; wishlist_run step 2 skips those (the wishlist's own retry owns them) and skips a failed search whose track already has one queued or running. Failures without a wishlist entry (slskd offline) are still re-queued hourly with no cap — a cap would drop them after a multi-hour outage. Download jobs unchanged (18 fail every hour with "FOREIGN KEY constraint failed": separate issue).

Cleanup on the live DB (server was down): 72 surplus wishlisted rows deleted, newest kept per track+playlist; 116 duplicate queued search jobs deleted, one kept per track (never-run first, then newest); stand-in rows and searches untouched. Backup data/crate-sync.pre-rt1u-dedup.db. Now wishlisted 2 rows / 2 tracks, 45 queued plain search jobs / 45 tracks.

Tests: handlers.test.ts handleWishlistRun (rt1u) x3, two of them checked to fail without the fix.
