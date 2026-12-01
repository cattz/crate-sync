---
# crate-sync-v5af
title: Download jobs for a deleted playlist re-download hourly, then fail on FK
status: completed
type: bug
priority: high
created_at: 2026-12-01T21:34:16Z
updated_at: 2026-12-01T21:48:26Z
---

Found while fixing rt1u (2026-12-01). 14 failed download jobs (+1 running) carry playlistId da66eebc-11e5-4caf-b648-4e399cc27e3c, a playlist no longer in the playlists table (1600 done jobs reference it; how it was removed isn't in the current logs). wishlist_run step 2 re-queues every failed download job hourly, no limit (attempts now 17-24). Each run starts a real slskd download (handleDownload acquires first), sometimes waits minutes, then the downloads insert/update at src/jobs/handlers/download.ts ~L199 throws 'FOREIGN KEY constraint failed' on playlist_id. So peers are hit every hour and files may pile up in slskd downloads/Unknown.

Fix options:
- download (and search) handler: check the playlist still exists before acquiring; if not, fall back to playlistId null (track still wanted as a liked song?) or complete the job as skipped.
- When a playlist is deleted or merged, cancel or delete its queued/failed jobs.
- Cap the hourly re-queue for download jobs (attempt < max_attempts): no slskd-outage concern like for search, but check the deferral path (download.ts ~L147) first.
- One-off cleanup: delete the failed jobs for the missing playlist (backup first), and check slskd downloads/Unknown for orphan files from these retries.

2026-12-01 interim cleanup: the 18 failed download jobs for the missing playlist were deleted to stop the hourly re-downloads (backup data/crate-sync.pre-v5af-jobs.db). The code fix and the slskd downloads/Unknown check are still open; new jobs for a deleted playlist will loop again until then.

Fix: removePlaylist and mergePlaylists(deleteSources) delete the playlist's queued/failed search and download jobs, inside one transaction with the junction rows and the playlist (running jobs are left to the handler check). handleSearch and handleDownload complete a job as `playlist_gone` when its playlist no longer exists, before any search or transfer; playlist-less (null) jobs are unaffected. The transaction also fixes a worse bug found here: a delete that failed on the downloads foreign key had already wiped the playlist's tracks. No live playlist was hit (the 7 empty playlists have no downloads rows). Failing deletes themselves are bean ae52.

Not done: an attempt cap on the hourly download re-queue (no remaining cause known), and the slskd downloads/Unknown check for orphan files.

Tests: playlist-service (pending jobs dropped, rollback on FK failure, merge both ways) and handler-details (search/download skip, null playlist still downloads); 6 of 7 checked to fail on the old code. Two existing search tests used a non-existent playlist "p1" and now seed one.
