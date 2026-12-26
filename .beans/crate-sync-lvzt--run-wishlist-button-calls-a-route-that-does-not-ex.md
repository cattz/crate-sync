---
# crate-sync-lvzt
title: Run Wishlist button calls a route that does not exist
status: todo
type: bug
priority: normal
created_at: 2026-12-26T18:17:41Z
updated_at: 2026-12-26T18:17:41Z
---

The "Run Wishlist" button on the Wishlist page calls `/wishlist/run` through the web client (`web/src/api/client.ts` ~L151), i.e. `/api/wishlist/run`. The server only has that handler in `jobRoutes` (`src/api/routes/jobs.ts` ~L183), mounted at `/api/jobs` (`src/api/server.ts`), so the real path is `/api/jobs/wishlist/run`. Nothing is mounted at `/api/wishlist`.

Found by reading the code while working on bg91; the button was not clicked, so the failure is expected but not observed.

Fix sketch:
- Confirm the failure against an isolated server (on a live one, a working call queues a real wishlist run).
- Point the client at `/jobs/wishlist/run`.
- Test: the client path matches a mounted route, and the click queues one `wishlist_run`.
