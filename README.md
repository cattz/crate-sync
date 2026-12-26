# Crate Sync

CLI tool to manage Spotify playlists and sync them with Lexicon DJ. Acquires missing tracks from configurable sources — local music libraries first, then Soulseek.

## Prerequisites

- Node.js 20+
- [slskd](https://github.com/slskd/slskd) running locally (for Soulseek downloads)
- [Lexicon DJ](https://www.lexicondj.com/) with REST API enabled
- Spotify Developer App credentials

## Setup

```bash
pnpm install
```

### Configuration

Create `~/.config/crate-sync/config.json`:

```json
{
  "spotify": {
    "clientId": "your-client-id",
    "clientSecret": "your-client-secret"
  },
  "lexicon": {
    "url": "http://localhost:48624",
    "downloadRoot": "/path/to/music/downloads"
  },
  "soulseek": {
    "slskdUrl": "http://localhost:5030",
    "slskdApiKey": "your-api-key"
  },
  "sources": {
    "priority": ["local:lossless", "soulseek"],
    "local": {
      "lossless": {
        "path": "/Volumes/Music/Lossless",
        "structure": "letter-artist-album",
        "formats": ["flac"],
        "fileOp": "copy"
      }
    }
  }
}
```

### Track sources

Missing tracks are acquired from the sources in `sources.priority`, in
order — the first source with a good match wins. Local filesystem sources
(`local:<name>`) are searched by navigating their folder structure (no
indexing): `structure` is one of `letter-artist-album` (`L/Artist/Album/…`),
`artist-album`, `flat` (`Artist - Title.ext` files), or `year-playlist`
(`2024/Playlist/Artist - Title.ext`). `fileOp` controls whether a matched
file is copied (safe for precious libraries) or moved. `"soulseek"` falls
back to the Soulseek network via slskd. Sources whose paths aren't mounted
are skipped automatically; everything is also editable in the web UI's
Settings page.

### Spotify Developer App

1. Create an app at https://developer.spotify.com/dashboard
2. Add `http://127.0.0.1:8888/callback` as a Redirect URI in the app settings
3. Copy the Client ID and Client Secret into your config

### Authenticate with Spotify

```bash
pnpm dev auth login
```

## Usage

```bash
# Check service connectivity
pnpm dev status

# Sync Spotify playlists to local database
pnpm dev db sync

# List playlists
pnpm dev playlists list

# Show playlist details
pnpm dev playlists show <id>

# Find duplicates
pnpm dev playlists dupes [playlist-id]

# Match a playlist against Lexicon library
pnpm dev lexicon match <playlist-id>

# Push a playlist's matched tracks into its Lexicon playlist (linked by id;
# created in the Lexicon "Spotify" folder if missing)
pnpm dev lexicon create-playlist <playlist-id>

# Link playlists to their Lexicon playlists: backfill unambiguous names
# (dry run; --execute writes), or link one by hand
pnpm dev lexicon link [--execute]
pnpm dev lexicon link <playlist-id> <lexicon-playlist-id>

# Search Soulseek
pnpm dev download search "artist - title"

# Full sync pipeline (match → review → download → Lexicon)
pnpm dev sync <playlist-id>
pnpm dev sync --all
pnpm dev sync <playlist-id> --dry-run
pnpm dev sync <playlist-id> --verbose   # Show per-track search diagnostics

# Spotify URLs work anywhere a playlist ID is accepted
pnpm dev sync https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M

# Interactive review of pending matches (side-by-side comparison)
pnpm dev review

# Manage match registry
pnpm dev matches list
pnpm dev matches confirm <id>
pnpm dev matches reject <id>

# Manage background jobs
pnpm dev jobs list
pnpm dev jobs list --status failed --type search
pnpm dev jobs retry <id>
pnpm dev jobs retry-all --type search
pnpm dev jobs stats

# Wishlist — retry failed searches on a schedule
pnpm dev wishlist run    # manual trigger

# Database status
pnpm dev db status
```

## Web UI

Crate Sync includes a web dashboard for browsing playlists, reviewing matches, monitoring downloads, managing the job queue, and settings.

```bash
# Start the API server + background job runner
pnpm dev serve

# In another terminal, start the frontend dev server
cd web && npx vite
```

The API runs on http://localhost:3100 and the frontend on http://localhost:5173 (proxies API requests automatically).

The `serve` command starts both the Hono API server and the background job runner. Use `--no-jobs` to disable the job runner if you only need the API.

For production, build the frontend and serve everything from the API:

```bash
cd web && npm run build
pnpm dev serve
```

## Match verification

Every accepted download stores a verification verdict (`passed`, `suspect`, or `failed`) with the match score and the evidence it was based on (audio tags vs. file path). A pass that rests only on the remote path and is weak (barely over the threshold, tags that disagree, no artist anywhere) is rejected and the next candidate is tried; the remaining weak passes (an untagged file whose path names the artist, a tag match barely over the threshold) are placed and flagged `suspect`.

### Verify the library

Re-check placed files against their Spotify tracks — either from the **Downloads page → "Verify Library"** button, or via the API:

```bash
# Only downloads that have never been verified (default)
curl -X POST localhost:3100/api/downloads/verify

# Re-check previously flagged suspects, or everything
curl -X POST localhost:3100/api/downloads/verify -d '{"scope": "suspect"}'
curl -X POST localhost:3100/api/downloads/verify -d '{"scope": "all"}'

# Restrict to one playlist
curl -X POST localhost:3100/api/downloads/verify -d '{"playlistId": "..."}'
```

Failures and suspects show up on the **Review page** with a "placed file" badge, the file path, and the reason they were flagged:

- **Confirm** — the file is the right track; the verdict is settled as manually passed.
- **Reject & Download** — the file is a wrong match; the source file is permanently blacklisted (never re-picked by search), a false-match label is recorded, and a re-download is queued.

The verify job never deletes or moves files — file removal only happens through the reviewed rejection flow.

### Audio fingerprinting (optional)

For independent evidence beyond string matching, the verify job can fingerprint the audio (Chromaprint → AcoustID → MusicBrainz) and compare by ISRC, then artist/title. A confirmed identification upgrades the verdict to passed; a confident identification of a *different* recording forces it to review. No result keeps the string verdict — a lookup failure never counts against a file.

```bash
brew install chromaprint    # provides fpcalc
```

Get a free API key at https://acoustid.org/new-application and add to `~/.config/crate-sync/config.json`:

```json
{
  "verification": {
    "enabled": true,
    "acoustidApiKey": "your-acoustid-key"
  }
}
```

## Improving the matcher

Every review decision (confirm/reject) is recorded as a labeled example in the `match_labels` corpus, including the full score breakdown that led to the decision. This makes matcher changes measurable instead of anecdotal.

```bash
# Rebuild labels from validation rejections (idempotent — re-run any time to
# pull in new rejections). Each rejection yields up to two views:
#   post-download: the tag identity validation judged
#   soulseek:      the remote path search-time ranking picked (replayed through
#                  the same filename parser, so "fooled" = ranking would still pick it);
#                  verified downloads become known-good labels for the same view
mise run labels:backfill

# Replay the corpus through the current matcher:
# fixed vs still-fooled false positives (grouped by cause),
# regressed good matches, and a diff vs the previous run
mise run matcher:eval
```

The web UI's **Matcher** page runs the same scoring on demand (without the diff) and lists the most recent labels.

When changing normalization, thresholds, or scoring in `src/matching/`, run `matcher:eval` before and after — a false positive that stops being accepted is a fix, a confirmed-good match that drops below the review threshold is a regression. A vitest suite pins the currently-healthy labels (`src/matching/__tests__/fixtures/labels.json`), so regressions also fail `pnpm test`. After intentional matcher improvements, refresh the fixture:

```bash
pnpm exec tsx scripts/matcher-eval.ts --export-fixture
```

A second, standalone corpus lives in `src/matching/__tests__/fixtures/vado-labels.json` (bg87): 673 hand-audited pairs of messy legacy tags (2003–2009: `Various | 06 - Wham - …`, swapped fields, typos, mojibake) against the Spotify track they really are, plus rejected look-alikes (karaoke, other songs). It is generated outside this repo (DJ-Permanente `reorg-files/scripts/vado_export_labels.py`) and covered by the same vitest invariants. Eval it, and re-pin after an improvement:

```bash
pnpm exec tsx scripts/matcher-eval.ts --fixture src/matching/__tests__/fixtures/vado-labels.json [--pin]
```

### Artist aliases

Renamed or abbreviated artists (`OMD` = Orchestral Manoeuvres In The Dark, `Santogold` = Santigold, `Terence Trent D'Arby` = Sananda Maitreya) live in the `artist_aliases` table and apply to every match, collab credits included (bg84). The table ships with 9 aliases seen in old tags.

```bash
crate-sync aliases list
crate-sync aliases add "Cansei De Ser Sexy" "CSS" --note "renamed 2004"
crate-sync aliases remove "Cansei De Ser Sexy"
```

A running `serve` picks up changes on restart. Run `matcher:eval` after adding aliases; `--pin` snapshots the table into the fixture.

### Backtesting a strategy on past data

`matcher:eval` scores one pair at a time. To see what a change would have *downloaded*, replay it over a frozen snapshot of real searches:

```bash
# Freeze today's data: app DB + slskd search history (slskd keeps 24 h only,
# so cut one regularly) and derive the corpus under data/backtest/<yyyymmdd>/
mise run backtest:snapshot

# Replay every named strategy over the latest snapshot, as a delta vs baseline
mise run matcher:backtest
mise run matcher:backtest -- --list                       # available strategies
mise run matcher:backtest -- --strategy duration-gate-10s --split holdout
mise run matcher:backtest -- --policy                     # retry budgets over rejection history

# Optional, slow (AcoustID/MusicBrainz rate limits), resumable: per-file
# tags, duration, fingerprint and ISRCs for audio-proof truth
mise run backtest:evidence
mise run matcher:backtest -- --audit                      # pipeline verdicts vs what the audio says
mise run matcher:backtest -- --tiers gold                 # judge on human + audio-proof truth only
pnpm exec tsx scripts/backtest-audit-to-review.ts         # dry run: placed files the audio contradicts → Review page (--execute to write)
pnpm exec tsx scripts/review-audio.ts                    # fingerprint the Lexicon file behind each pending proposal → data/backtest/review-audio.csv (--execute stores the verdict for the Review audio filter)
```

Once a snapshot has `files.jsonl`, its audio verdicts are merged into the truth automatically (`--no-audio` to leave them out).

A strategy is a set of options to the same ranking function production runs (`src/matching/ranking.ts`), declared in `src/matching/backtest/strategies.ts`. Tune on `--split tune`, report `--split holdout`. Read the coverage line: a strategy whose picks are mostly unjudged has not been proven better. Details in `ARCHITECTURE.md`.

## Debugging

Pass `--debug` to write detailed logs to `./data/crate-sync.log`:

```bash
pnpm dev --debug sync <playlist-id>
```

The log includes Soulseek search queries, filter/ranking steps, and candidate scores — useful for diagnosing why a track download failed.

## Development

```bash
pnpm test          # Run tests
pnpm lint          # Type-check
pnpm build         # Build for distribution
pnpm test:e2e      # Playwright browser smoke tests (isolated stack on ports 3105/3106/5175)
```

The E2E suite (`e2e/`) seeds its own throwaway config + SQLite DB under `e2e/.tmp/` and stubs Lexicon, so it never touches your real config, library, or services — safe to run alongside the dev servers.

## Backups

Back up the critical local state (SQLite DB, user config, Spotify tokens, slskd config):

```bash
mise run backup                       # ~/Backups/crate-sync/crate-sync-<timestamp>.tar.gz
mise run backup -- --with-downloads   # also include slskd/data/downloads (large)
mise run backup -- --out /Volumes/X   # custom destination
```

Or call the script directly: `scripts/backup.sh [--with-downloads] [--out DIR]`.

The DB is copied via SQLite's online `.backup` command, so it is safe to run while `serve` is up.

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for design decisions and [FEATURES.md](./FEATURES.md) for the full feature set.
