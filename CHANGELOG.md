# Changelog

## Unreleased

### Added
- **Verification & matcher UI** — the verification loop is now fully drivable from the web UI: (1) Downloads page shows a `suspect`/`verify failed` badge next to the status (tooltip: score, evidence source, reason), a "Verify:" filter (suspect/failed/passed/none yet), and a scope selector for the Verify Library button (unverified/suspects/all). (2) New **Matcher** page: corpus and verify-coverage stat cards, a "Run Eval" button that replays the match-labels corpus through the current matcher in-process (`POST /api/matching/eval`) showing fixed vs still-fooled false positives grouped by cause and any regressed good matches, plus the most recent labels; "Re-verify Suspects" queues a targeted verify job. Backing endpoints: `GET /api/matching/stats`, `GET /api/matching/labels`. (3) Settings gains a Fingerprint Verification section (enable toggle, AcoustID API key — write-only, never echoed back — and fpcalc path) wired through `GET/PUT /api/status/config`.
- **Added/Updated columns on the Playlists page** — sortable "Added" and "Updated" (last detected snapshot/metadata change) columns alongside Last Synced; sort state persists in the URL. Spotify's API does not expose playlist creation dates, so "Added" uses the earliest track add date when the playlist predates crate-sync, falling back to local first-import time (tooltip says which). Added/Updated render date-only; Source/date column widths adjusted so headers and values no longer collide.
- **Audio-fingerprint verification (bg57 part 3)** — the library_verify job can now escalate non-clean verdicts to independent audio evidence: Chromaprint `fpcalc` fingerprints the file, AcoustID identifies the MusicBrainz recording, and the expected track is compared by ISRC (MusicBrainz lookup) then artist/title strings. Fingerprint confirms → verdict upgraded to `passed` (`verifyMethod: fingerprint`, no review row); audio confidently identifies a *different* recording → forced `failed` → review; no/ambiguous result → the string verdict stands (a lookup failure can never contradict). Configure via `verification.enabled` + `verification.acoustidApiKey` (free key from acoustid.org) + optional `fpcalcPath` (`brew install chromaprint`); fully off by default and degrades gracefully when fpcalc or the key is missing. AcoustID calls throttled to ~3/s, MusicBrainz to 1/s.
- **Library verify job (bg57 part 2)** — new `library_verify` job re-checks placed downloads against their track's current metadata: `POST /api/downloads/verify` (scope: `unverified`/`suspect`/`all`, optional playlist filter) or the "Verify Library" button on the Downloads page. Fresh verdicts land on the download rows; failures and suspects become pending spotify→soulseek review matches (method `placed`) shown in the existing Review page with a "placed file" badge, file path, and flag reason. Confirming settles the verdict as manually passed; rejecting fails the verdict, permanently rejects the source file in rejection memory (re-search never re-picks it), records a false-positive corpus label, and queues a re-download. The job NEVER touches files — deletion stays behind the existing reviewed flow (regression-tested); verify runs don't write rejection memory either (only user rejections do). Missing files get a failed verdict without a review row.
- **Lexicon-inspired matching improvements (bg56)** — three upgrades ported from the Lexicon research (`docs/lexicon-matching.md`): (1) phrase-level version-descriptor stripping — `stripVersionDescriptors` deletes ~60 descriptor phrases anywhere in the title (DJ-pool tags like `quick hit clean`, `ck cut`, `redrum`, `xtendamix`; YouTube-rip noise like `official video`, `lyric video`), plus trailing remaster/edition suffixes and bracket unification so `[Radio Edit]` behaves like `(Radio Edit)`; wired into the fuzzy matcher's dj-strip fallback (only engages when the plain title disagrees). (2) Artist tokenization — `artistTokens` splits credits on `and/&/feat./ft./featuring/vs./,/// X` (case-sensitive ` X `, so "X Ambassadors" survives), strips DJ/MC honorifics, sorts; a shared exact token floors the artist score at 0.85, but ONLY when the title corroborates (≥ review threshold) — a shared artist must never rescue a different song by that artist (regression-tested against a real corpus case). (3) Artist-token fast path for library-wide Lexicon matching — candidates are bucketed by artist token once per sync; each track scores against its bucket first and falls back to the full scan unless the fast path already found a high-confidence match, so recall is identical to a full scan by construction. Verified against the bg58 eval corpus: no pinned false positive regressed, no confirmed-good match lost.
- **Matcher eval harness (bg58 part 2)** — `mise run matcher:eval` replays the match_labels corpus through the current matcher and reports fixed vs still-fooled false positives (grouped by cause: unknown-artist, remix-strip collision, dj-strip collision, duration conflict, string collision), kept vs regressed confirmed-good matches, and a diff vs the previous run (`data/matcher-eval-last.json`). `--export-fixture` snapshots the corpus to `src/matching/__tests__/fixtures/labels.json` with self-pinned invariants; a vitest suite asserts pinned false positives stay rejected and pinned good matches stay above the review threshold — so every matcher/normalization change (bg56) ships with a measured verdict. First run against the real corpus: 60 of 126 historical false positives are still accepted on string scoring alone (42 string collisions, 13 remix-strip, 5 dj-strip) — duration was the only defense; prime targets for bg56.
- **Match-labels corpus (bg58 part 1)** — every review confirm/reject now records a labeled example in the new `match_labels` table: expected (Spotify) TrackInfo, the candidate that was accepted/rejected, score, threshold, matcher method, and the sub-score breakdown captured at decision time (new `breakdown` column on `matches`, populated by the sync pipeline). Rejections keep the *original* matcher method, so false positives are attributed to the matcher, not the manual override; re-decided matches supersede their earlier label; label writes are best-effort and never block the review action. `mise run labels:backfill` reconstructs approximate labels from historical permanent rejections (score-below-threshold and duration-mismatch reasons; unparseable rows are skipped, never invented) — 146 labels from the current DB on first run. This corpus feeds the upcoming matcher eval harness (bg58 part 2).
- **Validation verdicts persisted on downloads (bg57 part 1)** — post-download validation now returns a full verdict instead of a bare boolean: `validateDownload` is renamed `verifyDownload` and every accepted download row records `verify_status` (`passed`/`suspect`/`failed`), `verify_score`, `verify_method` (tags vs path evidence), `verified_at`, and a JSON `verify_detail` with the per-field sub-score breakdown (new `breakdown` on `MatchResult`: title/artist/album/duration scores, effective weights, which title fallback fired, unknown-artist flag, boost flag). Passes within 0.1 of the threshold or won by a candidate with unknown artist are downgraded to `suspect` — still placed (behavior unchanged), but flagged for the upcoming `library_verify` re-check. Local-source placements (`validateAndPlace`) persist the same evidence. This is the audit trail the false-match corpus (bg58) and verification job (bg57 part 2) build on.
- **Lexicon matching research** — `docs/lexicon-matching.md` documents how Lexicon DJ's Track Matcher matches Spotify tracks against the local library (reverse-engineered from the app bundle): artist+title-only matching, the normalization/version-descriptor blacklist, strict artist-token + exact-title mode, and the two-stage Fuse.js fuzzy cascade (artist threshold 0.4 → title threshold 0.3). De-minified sources kept locally in `lexicon-src/` (gitignored).
- **Early stuck-transfer detection (bg53)** — the download scanner now checks the actual slskd transfer state once a download has been pending past `soulseek.remoteQueueTimeoutMs` (default 5min): transfers sitting "Queued, Remotely" without a byte transferred (or errored/cancelled/vanished — e.g. a missed SignalR FAILED event) are cancelled, cooldown-rejected, and rotated to the next candidate immediately instead of burning the full 30-minute timeout. Genuinely progressing transfers keep the long timeout. Completes the bg53 scope — SignalR COMPLETED/FAILED handling already existed and rotation was wired in bg51.
- **Search throughput (bg52)** — searches are now gated by an in-flight slot semaphore (new `soulseek.searchConcurrency`, default 2 to match slskd's hardcoded outbound capacity) instead of a pure time mutex, so up to 2 searches overlap POST→results while slskd's internal queue never backs up past our poll timeout. Results are accepted the moment slskd reports the search Completed — the old 4s "stabilization" wait ran entirely after completion, when results can no longer change, and is removed. `searchAndRank` accepts a resume start index wired to the job payload's `queryIndex` (previously read but ignored); note that rejection-memory filtering already makes re-searches progress to later strategies naturally.
- **Multi-candidate download jobs (bg51)** — the search handler now hands the top 5 ranked candidates to the download job, and a new `candidates` column on `downloads` persists them. On timeout or SignalR failure the pipeline rotates directly to the next untried candidate (filtered against rejection memory) instead of burning a full re-search per attempt; only when all candidates are exhausted does it fall back to search → wishlist. The download handler also skips candidates rejected since the search ran, and when the top candidate's user is at the per-user limit it picks the next candidate from another user instead of deferring the whole job. Backward compatible with old single-`file` job payloads. Also fixed the search handler's `failJob` call passing a stale third argument.
- **Uploader-quality ranking (bg50)** — Soulseek search results now carry `hasFreeUploadSlot`, `queueLength`, and `uploadSpeed` from the response envelope (previously discarded). Ranking still puts fuzzy score first, but near-ties (0.05 score bucket) are broken by free slot, then shorter queue, then higher upload speed — so a popular track with dozens of perfect-scoring sources picks one that will actually send the file instead of stalling behind a 500-deep queue. Missing fields (older slskd) degrade gracefully to score order.

### Fixed
- **Create Lexicon Playlist no longer produces silently-empty playlists** — Lexicon's `playlist-tracks` API returns HTTP 200 while dropping track ids that no longer exist, so stale confirmed matches (e.g. matches confirmed against since-deleted duplicate imports) yielded an empty playlist reported as success. The route now validates ids against the live library, resets stale matches to `pending` for re-matching, reads the playlist back, and reports added/stale/unmatched honestly (409 when nothing valid remains). New `POST /api/matches/revalidate` runs the same health pass globally — stale confirmed matches also broke tagging (TrackNotExist) and wrongly blocked downloads via the confirmed-match guard. One-off cleanup flipped 52 stale matches back to pending.
- **Tracks with a confirmed Lexicon match are no longer downloaded (bg59)** — once a track entered the download pipeline, nothing ever re-checked the matches table, so a match confirmed later (review UI, library growth) never revoked the queued download; the wishlist retried it for months and every success imported a duplicate file into Lexicon. The wishlist runner now skips and deletes entries whose track has a confirmed match, and the search handler completes such jobs as skipped ("already matched") with row cleanup. Rejected matches still download (the "Reject & Download" flow). Live cleanup removed 131 active rows across 75 affected tracks.
- **Duration gate at ranking time (bg54)** — the title+artist score boost no longer applies when both durations are known and differ by more than 30s (the validation threshold). Previously "Song (Extended Mix)" ranked at ≥0.9 for a radio-edit request via remix-stripping, got downloaded, failed validation on duration, and burned a full download + timeout cycle per wrong version. Correctly-timed candidates now outrank wrong versions before any download happens; unknown durations keep the boost (no recall regression).
- **Wishlist no longer re-downloads owned tracks; retry no longer strands rows (bg55 follow-up)** — the wishlist runner now skips (and deletes) wishlisted rows whose track+playlist already has a successful download; previously a stale entry kept re-searching and re-downloading a track on every retry cycle (the source of the ×7 duplicate downloads). The wishlist Retry endpoint no longer flips rows to `pending` — a dead-end state no pipeline path ever updated, which had stranded 475 orphan rows — the row stays `wishlisted` and is absorbed by the download handler on success.
- **Download pipeline cleanups (bg55)** — retry cycles no longer accumulate duplicate `downloads` rows: the download handler reuses/absorbs any existing non-done row per track+playlist (this also stops stale wishlisted rows from re-searching already-downloaded tracks, which caused up to ×7 duplicate downloads). `findDownloadedFile` is now constrained to the download's playlist folder and can require an exact size match, so a same-named file from another pending download can no longer be claimed, validated against the wrong track, and moved away. Deferred download jobs (per-user limit) now use a new `run_after` jobs column (30s delay) instead of busy-looping on every 1s poll with decaying priority — this also fixes the previously-broken `runAfter` references in the jobs API. Removed the dead `downloadBatch`/`searchAndRankBatch` path (no production callers; contained a query-collision bug that silently dropped tracks with identical cleaned queries).
- **Search timeout raised to 90s for slskd's outbound search queue** — slskd 0.22+ hardcodes outbound search concurrency to 2 and queues the rest; under load a search sits "Queued" past the old 30s wait, so crate-sync cancelled it and reported 0 results for every track. Ops note (2026-07-07): the same incident surfaced a 10GB `search.db` in slskd caused by unbounded search retention — retention is now set to 1 day in `slskd.yml`, and `searchDelayMs` should stay ≥ 8s so posting doesn't outpace slskd's ~8 searches/min drain rate.
- **Album rips no longer rejected by the artist gate (bg49)** — Soulseek candidates are now parsed from the FULL remote path, not just the basename. Files like `Artist/Album/01 Title.flac` (the dominant share format for popular music) previously parsed to an empty artist and were dropped as "artist mismatch" before ranking. Candidate TrackInfos are now derived from the basename split, the parent/grandparent directories, and an `Artist - Album` folder split — the matcher keeps whichever scores best. An unknown artist scores as uncertain (0.5, like a missing duration) instead of a hard mismatch; the artist gate still rejects when the filename explicitly names a different artist. Track-number stripping no longer eats numeric artists ("50 Cent", "113"). Post-download validation uses the same path-aware candidates, so untagged album rips validate correctly.
- **Infinite retry loop on download timeout (bg48)** — timed-out and SignalR-failed downloads now record a 24h cooldown rejection for the exact file, so the auto-retry search ranks a different source instead of deterministically re-picking the same dead one forever. The stale slskd transfer is also cancelled (best-effort) so it stops consuming the remote user's queue slots. Rejections now support transient cooldowns: new `expires_at` column on `rejections` (NULL = permanent), expired cooldowns are ignored by rejection filtering, and re-recording a rejection refreshes its reason/expiry (upsert). Transient download errors (timeout, network, "Too many files") no longer permanently blacklist candidates; validation failures remain permanent.

### Added
- **Backup script** — `scripts/backup.sh` and `mise run backup` task produce a timestamped tarball of the SQLite DB (via online `.backup`, safe while `serve` is running), user config, Spotify tokens, and slskd config. `--with-downloads` includes the audio cache; `--out` overrides the destination (default `~/Backups/crate-sync/`).
- **Pin Node 24 in mise.toml** — `[tools] node = "24"` so the native `better-sqlite3` binding stays ABI-compatible across global Node upgrades.
- **Tag from name toggle** — new `tagFromName` boolean on playlists (default on). When off, only manual tags are applied during Lexicon sync, skipping the playlist-name segment split. Toggle in PlaylistDetail header. Tag dedup is now case-insensitive but preserves original capitalisation.
- **Playlist source column and filter** — new `source` column on playlists table ("spotify", "file", "local") with migration + backfill. Source filter buttons on Playlists page. Source column in the table.
- **Import playlist from web UI** — "Import" button on Playlists page opens a modal with playlist name, format selector (TXT/CSV/M3U), textarea or file upload. Calls existing import API.
- **Remove duplicate tracks** — `playlists dedup <id> [--all] [--apply]` CLI command and `POST /api/playlists/:id/dedup` endpoint. Detects duplicates by same URI, same ISRC, or normalized title+artist. Dry-run by default, keeps first occurrence. 9 tests covering URI/ISRC/fuzzy dupes, no false positives, and dry-run safety.
- **Import playlists from files** — `playlists import <path>` CLI command and `POST /api/playlists/import` endpoint. Supports M3U/M3U8 (EXTINF), CSV (flexible column mapping), and TXT (Artist - Title) formats. Can import a single file or all supported files in a directory. `--dry-run` flag for preview.
- **Merge dry-run** — `--dry-run` flag on CLI and `dryRun` option on API to preview merge without modifying data.
- **Merge push** — `--push` flag on CLI to push merged playlist to Spotify after merge.
- **Per-playlist merge endpoint** — `POST /api/playlists/:id/merge` as alternative to bulk `/merge`.
- **Self-merge guard** — reject merging a playlist into itself (API 400, CLI error, service throws).

### Fixed
- **Candidate fallback on download failure** — when a Soulseek download fails (timeout, peer rejection), the next-ranked candidate is tried automatically instead of giving up. Download failures are now recorded as rejections so the same user is skipped on retry. All candidates are tried before marking a track as failed.
- **slskd destination not used in batch downloads** — `acquireAndMove()` now passes the playlist name as the slskd `destination` parameter, so batch downloads land in `downloads/{playlist}/` instead of the default remote-path location.
- **slskd webhook not triggering** — added `extra_hosts: host.docker.internal:host-gateway` to docker-compose so the webhook URL resolves from inside the container on Linux hosts.
- **Download validation accepts wrong duration in moderate mode** — moderate validation now rejects files with >30s duration mismatch (e.g. extended mix downloaded for a radio edit). Previously only strict mode checked duration, allowing wrong versions to be placed in Lexicon.

### Tests
- **API route tests** — added test suites for downloads, review, and status API routes covering request/response shape, filtering, error cases, and config updates.
- **Webhook API tests** — POST with valid download match, missing fields, no matching download, and non-downloading state.

### Added
- **Multi-source search in job handler (Phase 3)** — search handler queries local filesystem sources (via AcquisitionService) before falling back to Soulseek. Local matches are validated and placed directly in Lexicon/Incoming, skipping the download job. New `sourceId`/`sourceKey` columns on downloads table track which source found each track. Backward compatible with existing Soulseek-only workflows.
- **slskd webhook integration (Phase 2)** — `POST /api/webhooks/slskd/download-complete` endpoint for immediate download notification from slskd. Shell script hook for slskd's `DownloadFileComplete` event. When webhook is enabled, download scanner interval increases to 60s (safety net). Webhook config in `soulseek.webhook` section.
- **Job queue cleanup** — "Clear Done" and "Clear Failed" buttons on Queue page, auto-purge of completed/failed jobs older than configurable retention period (default 7 days), "Job Retention (days)" setting in Settings page.
- **Cleanup failed download files and empty folders** — `DELETE /api/downloads/:id/file` endpoint to delete physical files for failed downloads. "Delete File" button in web UI for failed downloads. `downloads clean --failed --empty-dirs` CLI command. Auto-cleanup of empty source directories after file moves.
- **Single track sync with Lexicon** — `matchTrack()` method on SyncPipeline, `POST /api/sync/track/:id` endpoint, "Sync with Lexicon" button on TrackDetail page, and `sync track <id>` CLI subcommand. Matches one track, tags if confirmed, respects rejection memory.
- **Multi-select and bulk toolbar** in web UI — reusable `useMultiSelect` hook, floating `BulkToolbar` component, checkbox selection in playlist table with select-all toggle, bulk delete and bulk merge actions.
- **Bulk rename** — `POST /api/playlists/bulk-rename` with find-replace, prefix, and suffix modes. Mandatory dry-run preview before applying. Web UI modal with mode selector and preview table.
- **Playlist statistics and dashboard** — `GET /api/playlists/stats` for library-wide stats (total playlists, tracks, duration). PlaylistDetail stats section with track count, total duration, unique artists, and top artist. Dashboard library stats cards including total duration.
- **Playlist metadata (tags, notes, pinning)** — new `tags` (JSON text), `notes` (text), and `pinned` (integer) columns on `playlists` table. `PATCH /api/playlists/:id` endpoint for metadata updates. Pinned playlists sort to top. Tag badges on playlist rows with tag-based filtering. PlaylistDetail: editable notes textarea (saves on blur), tag editor with autocomplete, pin/unpin toggle.

## 0.4.0 — 2026-03-17

### Added
- **Multi-strategy search query builder** — searches now try up to 4 strategies (full, base-title without remix suffix, title-only, keywords) and stop at the first that returns results. Fixes 0-result searches for remixes, live sessions, and long titles.
- **Job queue architecture** — background job runner with SQLite polling, exponential backoff, and parent-child job relationships. Decomposes the sync pipeline into independent jobs (spotify_sync → match → search → download → validate → lexicon_sync).
- **Job CLI commands** — `jobs list`, `jobs retry`, `jobs retry-all`, `jobs stats` for managing background work from the terminal.
- **Wishlist** — automatic retry of failed searches on a backoff schedule (1h → 6h → 24h → 7d). Runs periodically via the job runner or manually via `wishlist run`.
- **Queue page** in web UI — live job list with status filters, stats cards, retry/cancel actions, and drill-down to job details with payload/result/child jobs.
- **`--verbose` flag** for `sync` command — shows per-track search diagnostics: which query strategy succeeded, all strategies tried with result counts, top candidates.
- **Job runner config** — `jobRunner.pollIntervalMs` and `jobRunner.wishlistIntervalMs` in config.json.
- **`--no-jobs` flag** for `serve` command — start the API server without the background job runner.
- **Jobs API** — REST endpoints for listing, filtering, retrying, cancelling jobs, plus SSE stream for real-time updates.

- **Review page** in web UI — side-by-side Spotify vs Lexicon comparison for pending matches with confirm/reject and bulk actions.
- **Track detail page** in web UI — full lifecycle view: Spotify metadata, playlist membership, matches, downloads, related jobs.
- **`review` CLI command** — interactive terminal review of pending matches with side-by-side comparison (y/n/a=all/q=quit/s=skip).
- **Track lifecycle API** — `GET /api/tracks/:id/lifecycle` aggregates data from tracks, matches, downloads, and jobs tables.
- **Match API enrichment** — `GET /api/matches` now includes `targetTrack` (Lexicon track info) alongside `sourceTrack`.

### Changed
- `serve` command now starts the job runner alongside the API server by default.
- `POST /api/sync/:playlistId` now also creates a root job in the queue.
- `acquireAndMove` in DownloadService is now public (used by job handlers).
- `DownloadResult` includes `strategy` and `strategyLog` fields for observability.

## 0.3.0 — 2026-03-15

### Added
- **Web UI** — Hono API server (`crate-sync serve`) + React/Vite frontend
  - Dashboard with service status and stats
  - Playlist browsing with track listings
  - Interactive match review (confirm/reject)
  - Download monitoring with status filters
  - Settings editor for matching thresholds and download config
  - SSE-based real-time sync progress streaming
- **Improved track matching** — ported techniques from slsk-batchdl
  - Damerau-Levenshtein edit distance (handles transpositions)
  - Unicode/diacritics normalization, artist normalization ("the", "&")
  - Stopword removal for Jaccard similarity
  - Artist containment floor for "feat." cases
  - Remix suffix stripping with fallback matching
  - Context-aware weight profiles (lexicon, soulseek, post-download)
  - Album dimension with proportional weight redistribution
  - Configurable artist reject gate for Soulseek

## 0.2.0 — 2026-03-10

### Fixed
- **Lexicon API endpoints** — corrected `getTrack`, `createPlaylist`, `addTracksToPlaylist`, and `setPlaylistTracks` to use proper paths (`/track?id=`, `/playlist`), methods (`PATCH` instead of `PUT`), and integer track IDs
- **Lexicon track field mapping** — read `location`, `albumTitle`, `duration` (seconds) instead of wrong field names
- **Lexicon `searchTracks`** — use client-side filtering (API has no search endpoint)
- **Lexicon `getPlaylistByName`** — recursively traverse playlist tree instead of only checking top level

### Added
- **`playlists repair <id>`** — re-match playlist tracks against Lexicon, optionally download missing via `--download`
- **`playlists push [id]`** — push local changes back to Spotify API, with `--all` for bulk
- **`crate-sync status`** — show service connectivity and database stats
- **Retry utility** — exponential backoff with jitter for transient network failures
- **Health checks** — pre-flight connectivity checks in sync, download, and lexicon commands
- **Progress bars** — visual progress indicators for sync and download operations
- **Graceful shutdown** — Ctrl+C handling with cleanup during long operations

## 0.1.0 — 2026-03-09

Initial implementation of the unified crate-sync CLI.

### Added
- **CLI framework** with Commander.js — all command groups registered
- **Local SQLite database** with Drizzle ORM for persisting Spotify data
- **Spotify integration** — OAuth flow, playlist/track sync to local DB
- **Lexicon DJ integration** — REST API client for reading library and managing playlists
- **Soulseek integration** — slskd REST API wrapper for searching and downloading
- **Matching engine** — pluggable strategy system (ISRC exact, fuzzy weighted scoring, composite)
- **3-phase sync pipeline** — batch match → interactive review → concurrent download
- **Download service** — search, filter, rank, download, validate tags, move to playlist folder
- **CLI commands**: auth, db, playlists, lexicon, download, matches, sync
- **17 tests** for the matching engine
