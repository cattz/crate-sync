# Crate Sync

This project is intended to build a helper tool to manage my Spotify playlists (maybe Tidal as well) adn sync them with Lexicon.
This is basically a mix of 2 separate projects that I started:

- `sldl-python` is a tool that, given a spotify playlist, syncs that list songs with a playlist with the same name in LexiconDJ. For the songs that can not find in Lexicon, it tries to download them form different sources. Currently only Soulseek is implemented.

- `spoty-poty` is a tool that helps me manage my Spotify playlists: rename, merge, fix, remove duplicates, etc.

- `slsk-batchdl` is a tool I took as a starting poitn for `sldl-python`. I's kept for reference.

Some design notes:

- I want the Spotify data to persist locally (probably Sqlite) so we do not get into throttling issues with Spotify.

- Song matching is very important and we use it in several places. It should be pluggable and easier to maintain.
    - Spotify -> LexiconDJ
    - Spotify -> soulseek
    - Soulseek download -> Spotify -> Lexicon
    - Spotify -> spotify for matching lists with duplicates
    - ...

- Since manual intervention to confirm/deny matches will be unavoidable, I want to keep a *central* location to list all the known false matches.

The feature set and architecture were designed up front and are now
implemented — see `FEATURES.md` and `ARCHITECTURE.md` for the living
design docs, and beads (see Workflow) for work-package history.

## Design System

When building or modifying any UI components, always follow the rules in `design-rules/DESIGN.md`. Key rules:
- Use `table-layout: fixed` with `<colgroup>` on ALL data tables
- Never use `\u2014` in JSX text — use the actual `—` character
- Don't change table column widths unless explicitly asked
- Inline feedback, no toasts/alerts
- No per-row action buttons — use click-to-navigate + bulk toolbar

## Testing — CRITICAL

**Always write tests for destructive operations before shipping.** Any code that deletes, removes, or modifies data on Spotify, Lexicon, or the local DB MUST have tests covering:
- Happy path
- Edge cases (empty data, all-local tracks, null fields)
- Safety checks (confirmation prompts, refusal to empty playlists)
- The exact scenario that would cause data loss

Push to Spotify has already destroyed playlists. Never again. Run `npx vitest run` before committing.

## Matching engine changes — CRITICAL

Any behavioral change to matching (src/matching/, candidate generation and
ranking in download-service / src/sources/ / acquisition-service, validation
thresholds/verdicts, near-miss/veto rules) MUST:
- Add an entry to `docs/matching-changelog.md` (change, motivation, expected,
  observed, status) — update "Observed" later when real-world evidence lands.
- Run `mise run matcher:eval` before AND after; record the delta in the entry.

## Workflow

- Use Claude Code native tasks to track work items organically during conversations.
- **Create a beads issue (`bd -C ~/Repos/xd/music create --title "[crate-sync] …" -l crate-sync`) for any significant piece of work** — a new feature, a bug fix beyond a one-line typo, a refactor — before or as you start it, not just when updating an existing one. The tracker is shared by all of `music/`; issues from before 2026-12-31 keep their `crate-sync-…` IDs, and `.beans/` is a frozen copy: never edit it.
- Commit changes for each issue (work package) separately before moving on to the next one.
- **Before every commit:**
  - Update CHANGELOG and any relevant docs (README, etc.)
  - **Update docs with every change, not just at the end of an issue**: `ARCHITECTURE.md` for structural/design changes, `README.md`/`FEATURES.md` for anything user-facing, plus the topic-specific docs under `docs/` (e.g. `docs/matching-changelog.md` per the matching-engine rule above).
  - Update the issue (`bd close` / `bd note`) if the work completes or advances it