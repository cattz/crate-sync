---
# crate-sync-bg78
title: "Health check: detect slskd bind-mount drift from config.soulseek.downloadDir"
status: todo
type: task
priority: high
created_at: 2026-11-27T00:00:00Z
updated_at: 2026-11-27T00:00:00Z
---

## Problem

On 2026-11-27 downloads stopped flowing: in ~1h the app started 271 slskd
downloads, gave up on 200 and placed 2. slskd itself was completing transfers.

Root cause: the 2026-11 `~/Repos` regroup moved the repo from
`~/Repos/Music/crate-sync` to `~/Repos/xd/music/Music/crate-sync`, but the
`slskd` container (created 2026-04-29) kept its compose working dir and
`./data:/app` bind mount at the old path. When it restarted
(`restart: always`), Docker recreated the old path as empty dirs, so slskd:

- wrote completed files to `~/Repos/Music/crate-sync/slskd/data/downloads`
  while the scanner watched `config.soulseek.downloadDir` (new path) and timed
  every transfer out, then rotated and re-downloaded;
- ran on a stock `slskd.yml` (no bg77 `retention.files`, no tuned search
  retention), with an empty `scripts/` mount.

`health:check` didn't catch it: it reads `./slskd/data/...` relative to the
repo, so it reported the stale, frozen `search.db` (1.35GB) at the new path and
had no way to know slskd was writing elsewhere.

Fixed operationally: `docker rm -f slskd && docker compose up -d --no-build`
from the new `slskd/` dir, moved 172 stranded files into the new downloads
dir, triggered orphan rescue.

## Work

- [ ] In `scripts/health-check.ts` Soulseek section, `docker inspect slskd`
      (degrade gracefully if docker/container absent) and compare the `/app`
      mount source + compose `working_dir` label against the repo's
      `slskd/` dir and `config.soulseek.downloadDir`. `CRITICAL` on mismatch.
- [ ] Cheaper symptom signal, works without docker: ratio of "Giving up on
      acquisition … timed out" vs placements in the recent log window, or
      slskd API transfers `Completed, Succeeded` whose file isn't under
      `downloadDir`. `CRITICAL` when slskd reports successes the app never sees.
- [ ] Tests for the new checks (mismatch, match, docker unavailable).
- [ ] Update the app-health skill notes + CHANGELOG.
