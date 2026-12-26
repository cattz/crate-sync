---
# crate-sync-bg47
title: Allow pushing local/file playlists to Spotify
status: completed
type: task
priority: normal
created_at: 2026-04-12T00:00:00Z
updated_at: 2026-08-02T00:00:00Z
---

## Problem

Local and file-imported playlists have no `spotifyId`, so "Push to Spotify" is blocked. There's no way to create a new Spotify playlist from a local/imported one.

## Behaviour

- If a playlist has no `spotifyId`, push should **create** a new Spotify playlist and link it (set `spotifyId` on the local row).
- Tracks need Spotify URIs to be added. Tracks without a URI should be searched on Spotify first (by title+artist) and matched.
- After creation, subsequent pushes update the existing Spotify playlist as usual.

## Considerations

- What to do with tracks that can't be found on Spotify — skip them and report, or fail the push?
- Should the Spotify search for matching tracks be automatic or require review?
- The playlist name in Spotify should match the local name (sanitised if needed — Spotify doesn't allow `/` in names).

## Key files

- `src/services/spotify-push.ts` — push logic, currently requires `spotifyId`
- `src/services/spotify-api-client.ts` — Spotify API, needs a `createPlaylist` method
- `src/commands/playlists.ts` — push CLI command
- `web/src/pages/PlaylistDetail.tsx` — push button (currently hidden/disabled without spotifyId?)

## Resolution — 2026-08-02

Considerations resolved: skip-and-report unmatched tracks (never fail the whole
push), matching is fully automatic using the existing fuzzy matcher at
auto-accept confidence only (no new review UI), `/` sanitized to `-` for the
Spotify-side name.

- `spotify-api-client.ts` already had `createPlaylist`/`searchTracks` — no
  changes needed there.
- `spotify-push.ts`: when `!playlist.spotifyId`, tracks missing a real
  `spotifyUri` are searched on Spotify and matched via the existing
  `createMatcher` (`lexicon` weight profile, reused unmodified — not a
  matching-engine behavioral change, so no `matching-changelog.md` entry).
  High-confidence matches get linked; unmatched tracks are skipped and
  reported. Zero matches → throws (no empty-playlist creation). Dry run does
  no writes. After creation the rest of the original push flow (diff, add
  tracks) runs unchanged since the newly created Spotify playlist is empty.
- Playlist-name sanitization (`/` → `-`) applied both at creation and in the
  existing rename-diff check, so a slash-containing local name doesn't loop-
  fail future pushes trying to rename Spotify back to the raw name — relevant
  here since the DJP naming convention (`Genre/{genre}/{tempo}`) uses `/`.
- New `PlaylistService.linkToSpotify` / `attachSpotifyMatch` (the latter
  dedupes onto an existing track row when `spotify_id` already exists
  elsewhere in the DB — required a new `IPlaylistTrackRepository.removeTrack`
  to safely repoint the playlist junction).
- CLI `playlists push <id>` no longer refuses playlists without a Spotify ID;
  `--all` intentionally still filters to already-linked playlists only (no
  surprise mass-creation from a bulk command).
- Web: button label switches to "Create on Spotify" when `spotifyId` is null;
  result line shows created/unmatched.
- Tests: `spotify-push.test.ts` (creation flow, sanitization, partial-match,
  all-unmatched throw, dry run, search-failure resilience, skip-when-already-
  linked, review-confidence-not-accepted, blank title/artist skip) and
  `playlist-service.test.ts` (`linkToSpotify`, `attachSpotifyMatch` incl. the
  dedupe-repoint path). Also two real-DB integration tests exercising the
  actual `attachSpotifyMatch` write → `getPlaylistDiff` read interaction that
  the mocked unit tests can't reach, including the dedupe-repoint path end to
  end. `npx vitest run`: 732/732 passing.
