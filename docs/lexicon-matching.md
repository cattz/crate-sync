# How Lexicon DJ matches Spotify tracks

Findings from reverse-engineering the Lexicon desktop app (`/Applications/Lexicon.app`,
July 2026 build). Lexicon is an Electron app; its `app.asar` was extracted and the
renderer bundle de-minified. The sources live in `lexicon-src/` (gitignored — it is
decompiled proprietary code, do not commit or share):

- `lexicon-src/renderer-pretty.js` — full de-minified renderer bundle (line numbers below refer to this file)
- `lexicon-src/matching-normalization.js` — excerpt: the normalization + strict-match module
- `lexicon-src/matching-fuzzy-yr.js` — excerpt: the fuzzy matching entry point (`Yr`)
- `lexicon-src/worker639.js`, `worker182.js` — de-minified worker bundles (not matching-related)

## TL;DR

Lexicon's Track Matcher compares **artist + title strings only** — no duration, album,
ISRC, or BPM. Two modes, controlled by a "strict search" toggle:

- **Strict**: exact equality of heavily-normalized strings, with an artist-token hash index.
- **Fuzzy** (default): Fuse.js 6.4.3 in two cascaded stages — artist first
  (threshold 0.4), then title among the artist survivors (threshold 0.3).
  Displayed score = `(1 − fuse.score) × 10`.

Most of the matching quality comes from the **normalization rules**, not the algorithm.

## Pipeline

### 1. Fetching the Spotify playlist

`SpotifyClient.getTracksFromPlaylistClientPreferred` (`renderer-pretty.js:198716`):

- If the user connected Spotify inside Lexicon: direct Web API call to
  `/playlists/{id}/tracks` (paginated).
- Otherwise: proxied through Lexicon's own server, `GET /spotify/playlist-tracks?playlistLink=...`.

Each track is reduced to (`fromSpotifyTrack`, `renderer-pretty.js:151789`):

```js
{
  artist: track.artists.map(a => a.name).join(", "),
  title:  track.name,
  line:   `${artist} - ${title}`,   // shown as "Input" in results
  _spotifyId: track.id              // carried through, not used for matching
}
```

Everything else from the Spotify payload is discarded for matching purposes.

### 2. Normalization (module `76909`, `renderer-pretty.js:216524`)

**Title cleaner** (`eK`, exported as `f`) — applied to both input and library titles:

1. Strip trailing ` - hd|qhd|1080p|720p|4k|mix|original`.
2. Strip trailing ` - remaster(ed)` with optional year before/after.
3. Strip trailing edition suffixes: `deluxe|anniversary|special|collector's|limited|expanded|platinum|gold|super|ultimate edition`, optionally combined with remaster.
4. Remove any `(feat|ft|with ...)` trailing segment.
5. Remove ` -clean` suffix.
6. Delete a large blacklist of version descriptors anywhere in the string
   (case-insensitive, global): `extended version, vocal version, original version,
   extended mix, original mix, bootleg, club mix, club edit, intro remix, short edit,
   clean short edit, dirty short edit, dirty edit, dirty intro, intro dirty,
   quick hit clean, dirty extended, intro mix, radio edit, radio mix, radio version,
   remix, rmx, super clean, dj intro, dj outro, ck cut, ck intro, ck quantized edit,
   ck fix, loop outro, hype intro, acapella, instrumental, single version, mixed cut,
   remastered, long version, short version, lyric video, video remix, smashvids,
   xtendz, xtendamix, ultimix, x-mix, redrum, redub, dance mix, official video,
   official (hd|music) video, official audio, music video, lyrics video`.
   (Clearly tuned for DJ-pool releases.)
7. Convert `[ { <` → `(` and `] } >` → `)`.
8. Delete parenthesized qualifiers: `(extended|original|clean|extra clean|clean edit|
   edit|clean intro|intro clean|clean extended|dirty|intro|single|extend|quickhit|
   xxx|master|remaster|live|unofficial|main|deluxe|bonus track|album version)`.
9. ` and ` → ` & `.
10. Slugify (removes diacritics and `$ & %`, `replacement: " "`, `strict: true`),
    lowercase, trim.

**Artist cleaner** (`VA`, exported as `k`):

1. Remove `dj ` / `mc ` prefixes (word-anchored) and leading `the `.
2. Remove apostrophes.
3. Split into tokens on: ` and `, ` & `, ` feat. `, ` ft. `, ` vs. `, `, `, ` / `, ` X `.
4. Optionally sort tokens alphabetically (fuzzy mode sorts; strict mode preserves order
   but then indexes each token individually, so order is irrelevant there too).
5. Rejoin with ` and `.

**Artist tokenizer** (`Lr`, exported as `v`): splits the cleaned artist back into
individual tokens; each token additionally lowercased, cut at ` feat`/` ft`/` with`,
`&`/`+` normalized to commas, slugified.

### 3a. Strict mode (`MO`, `renderer-pretty.js:216559`)

1. Build a `Map<artistToken, LibraryTrack[]>` — every library track is indexed under
   **each** of its individual normalized artist tokens.
2. For each input track: for each of its artist tokens, look up the bucket and accept
   any track where `eK(libTitle) === eK(inputTitle)` (exact string equality).
3. So a match requires **≥1 shared artist token AND identical normalized titles**.
   Score is hardcoded to 1 (displayed as 10).

### 3b. Fuzzy mode (`Yr`, `renderer-pretty.js:188522`) — the default

Uses **Fuse.js 6.4.3** (bundled, `renderer-pretty.js:186293`).

1. **Artist stage**: library tracks get
   `artistForTrackMatching = slugify(VA(artist)).toLowerCase().replace(/\./g, "")`.
   Fuse options: `threshold: 0.4, minMatchCharLength: 3, shouldSort: false, includeScore: true`.
   - If the input artist contains ` and ` with multiple artists, each artist is
     searched separately and the best (lowest) score per library track wins.
2. **Title stage**: a second Fuse index is built over **only the artist-stage
   survivors**, on `titleForTrackMatching = slugify(eK(title))`.
   Fuse options: `threshold: 0.3, minMatchCharLength: 3, findAllMatches: true`.
   - If the input line has no artist at all, the title search runs against the whole
     library batch instead.
3. Final score = `1 − fuse.score` from the title stage. **All** candidates are kept
   (deduped by track id) and sorted by score in the UI — not just the best one.

The library is streamed in batches from the local DB (`renderer-pretty.js:188628`);
an input line lands in "Not found" only if it missed in *every* batch. A
"track filter" restricts the search to local-only or streaming-only tracks.

## Takeaways for crate-sync's matcher

- **Copy the normalization blacklist.** The version-descriptor stripping (radio edit,
  extended mix, DJ-pool tags like `redrum`, `quick hit clean`, `ck cut`, `xtendamix`)
  is where Lexicon's practical accuracy comes from and maps directly onto our
  Spotify → Lexicon and Spotify → Soulseek matching.
- **Artist-first cascade is cheap and effective.** Fuzzy title matching only runs
  against a small artist-filtered candidate set — good fit for our pluggable matcher
  pipeline (artist gate → title score).
- **Multi-artist handling**: split on all separators (`&`, `feat.`, `vs.`, `,`, `/`,
  ` X `), sort tokens, match on *any* shared artist.
- **They use no duration/ISRC check.** We have duration from both Spotify and
  Lexicon's API — adding a duration tolerance (±2–3 s) on top of Lexicon-style string
  matching should beat Lexicon's own matcher on precision.
- **Score semantics**: Fuse.js score is edit-distance-ish, not a confidence
  probability. Lexicon shows `(1 − score) × 10` and keeps everything above the 0.3/0.4
  thresholds; manual confirmation is still expected — consistent with our plan for a
  central false-match list.

## Reproducing the extraction

```bash
npx @electron/asar extract /Applications/Lexicon.app/Contents/Resources/app.asar out/
npx js-beautify -f out/renderer/main_window/index.js -o renderer-pretty.js
```
