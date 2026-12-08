---
# crate-sync-3uhl
title: 'CLI playlists push: no confirm path, misreports unconfirmed pushes'
status: todo
type: bug
priority: normal
created_at: 2026-12-08T14:00:40Z
updated_at: 2026-12-08T14:00:40Z
---

`crate-sync playlists push [id] [--all]` (src/commands/playlists.ts ~L472) calls `pushPlaylist` without `confirmed` and ignores `summary.requiresConfirmation`.

When a push would remove more than 3 tracks, `pushPlaylist` stops before touching Spotify and returns `requiresConfirmation` with the would-be counts. The CLI then:
- prints "Removed N track(s)" / "Added N track(s)" as if the push happened (nothing changed on Spotify);
- refreshes the snapshot id anyway;
- offers no way to confirm, so a large legit removal can only be pushed from the web UI.

Found while fixing iis4 (merge `--push` now handles requiresConfirmation; plain `push` does not).

Fix sketch:
- On `requiresConfirmation`: print "Not pushed: <confirmationMessage>" and skip the change lines and the snapshot refresh.
- Add `--yes` (or interactive prompt per playlist) that re-runs with `confirmed: true`; never auto-confirm under `--all` without the flag.
- Tests: unconfirmed big removal prints Not pushed and makes no Spotify write; `--yes` pushes; `--all` without `--yes` never confirms.
