---
name: app-health
description: Run and interpret crate-sync's aggregate health check — matcher quality, wishlist growth, downloads/matches/folders, fingerprint/tag verification, playlist sync staleness, Soulseek/slskd ops, jobs, and log/disk resource growth. Use when asked to check app health, run a health check, see how the matcher/wishlist/downloads are doing, or investigate repeated/duplicate downloads.
---

# App Health Check

Runs crate-sync's two read-only diagnostic scripts and synthesizes their
output into one report with severity-ranked action items. Both scripts are
idempotent and only write their own snapshot/cache files — safe to run
anytime, including in the middle of other work.

## Steps

1. **Run `mise run matcher:eval`** (`scripts/matcher-eval.ts`). It replays
   the `match_labels` corpus through the current matcher and reports:
   - `fixed` / `fooled` false positives (fooled = bad, matcher still accepts
     a known-bad match)
   - `kept` / `regressed` confirmed-good matches (regressed = bad, a
     previously-good match now scores below the review threshold)
   - A diff vs. the last run (`data/matcher-eval-last.json`) — "newly bad"
     entries mean something regressed since the last check.

   If the diff shows newly-bad entries, flag it clearly and point at the
   `docs/matching-changelog.md` protocol (run eval before/after any matcher
   change, add a changelog entry with Change/Motivation/Eval delta/Expected/
   Observed/Status).

2. **Run `mise run health:check`** (`scripts/health-check.ts`). It prints
   eight sections and ends with a `=== Summary ===` of `[WARN]`/`[CRITICAL]`
   flags, plus a trend-vs-last-run diff (`data/health-check-last.json`) for
   wishlist/shelved/pending-review/log-size/stale-playlist/failed-job counts:
   - **Downloads pipeline** — status counts, stuck `downloading` rows past
     the configured timeout, duplicate active rows for the same
     track+playlist (a dedup regression if non-zero), `done` rows whose file
     vanished from disk. Held re-queues (bg91, `CRITICAL`): the hourly sweep
     found too many lost files at once, or their folder/the download root
     missing. Check the storage (unmounted, moved, bg78 mount drift) before
     releasing them on the Wishlist page.
   - **Wishlist health** — total, age buckets, retry-proximity-to-giveup,
     overdue count, shelved (gave-up) count and oldest age.
   - **Matches & review backlog** — match counts by status, oldest
     pending-review age, rejection growth rate, `match_labels` corpus size,
     recency of the last `matcher:eval` run.
   - **Fingerprint/tag verification** — `verifyStatus` distribution, count of
     fingerprint-`contradicted` failures, latest `tag-scan` CSV age and
     mismatch-severity counts (compare against the baseline narrative in
     `docs/matching-changelog.md`).
   - **Playlist sync staleness** — Spotify-linked playlists that haven't
     synced in 7+ days (staleness signal only — can't distinguish "failed"
     from "never attempted", no failure column exists yet).
   - **Soulseek/slskd ops** — configured search pacing vs. slskd's hardcoded
     2-slot cap, `search.db` file size (watch for a repeat of the 2026-07-07
     10GB-bloat incident), and a live poll of slskd's search states for a
     wedge (many `Queued` / stale `InProgress`, the failure mode that once
     needed `docker restart slskd`).
   - **Jobs** — counts by status/type, stuck `running` jobs.
   - **Logs & disk/DB resources** — log file size (no rotation exists, see
     beads `crate-sync-bg65`), DB + WAL size, **top repeated log lines**
     (a repeat count in the thousands is the signature of the bg64-class bug:
     a job re-processing the same failed item every cycle instead of
     recording a rejection), and free disk space on the data/download
     volumes.

3. **Optional**: mention `mise run tag-scan` as a deeper, slower library
   audit — don't run it by default; `health:check` already picks up its
   most recent CSV output if one exists under `~/Backups/crate-sync/`.

4. **Synthesize** a single report with sections mirroring the script output —
   **Matcher Quality / Wishlist / Matches & Review / Verification /
   Playlist Sync / Soulseek Ops / Jobs / Logs & Disk** — each with current
   numbers and the delta since last run, followed by an **Action Items**
   list ranked most-severe first. Treat these as reasonable default
   thresholds (the scripts already apply them and print `[WARN]`/
   `[CRITICAL]` accordingly — surface those, don't re-derive):
   - `CRITICAL`: duplicate active download rows, a stale/wedged slskd search,
     `search.db` over ~1GB, repeated-log-line loops, free disk space under
     ~5GB.
   - `WARN`: stuck downloading/running rows, missing-file `done` rows,
     wishlist items over 7 days old, oversized log/WAL files, stale
     playlists, `matcher:eval`/`tag-scan` staleness.

5. **Cross-reference open beads issues** (`bd -C ~/Repos/xd/music list -l crate-sync`) — `crate-sync-bg64` (download-
   scan validation loop) and `crate-sync-bg65` (log rotation) were filed from
   a past run of this check. If their symptoms (repeated-line loop, oversized
   log) still show up in a fresh report, say so explicitly so they don't get
   silently re-discovered every time instead of actually fixed.

## Notes

- Both scripts assume they're run from the repo root (relative paths like
  `./data/crate-sync.log`, `./slskd/data/data/search.db`).
- `health:check`'s slskd/search-state section requires slskd reachable at
  `config.soulseek.slskdUrl`; it degrades gracefully (prints a reachability
  message) if not.
- Neither script fixes anything — they're pure reporting. If the report
  surfaces a new bug (not already tracked in beads), propose filing a new
  ticket rather than fixing it inline, unless the user asks for the fix.
