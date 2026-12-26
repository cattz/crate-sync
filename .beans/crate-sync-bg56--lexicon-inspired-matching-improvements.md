---
# crate-sync-bg56
title: "Matching engine: Lexicon-inspired normalization and artist tokenization"
status: completed
type: task
priority: normal
created_at: 2026-07-08T00:00:00Z
updated_at: 2026-07-08T00:00:00Z
---

Epic: crate-sync-epic-matching-improvements

## Background

Reverse-engineered how Lexicon DJ's Track Matcher matches Spotify tracks against the
local library — see `docs/lexicon-matching.md` (sources in `lexicon-src/`, gitignored).
Lexicon matches on artist+title strings only; its practical accuracy comes almost
entirely from normalization rules tuned for DJ libraries. Our matcher
(`src/matching/`) already beats it on signal (duration, album, ISRC, weighted
composite), but its normalization and artist handling are thinner. This bean ports
the parts worth stealing. Related: bg37 (artist spelling variants, done) covered
punctuation collapse; this extends to multi-artist splitting.

## Improvements

### 1. Phrase-level version-descriptor blacklist

`REMIX_KEYWORDS`/`DJ_SUFFIX_KEYWORDS` in `src/matching/normalize.ts` are single-word
sets, and `stripRemixSuffix` only fires on trailing ` - suffix` / final `(suffix)`
groups. Lexicon deletes whole phrases anywhere in the title. Port from its blacklist
(full list in `docs/lexicon-matching.md` §2) what we don't already cover, notably the
DJ-pool descriptors: `quick hit clean`, `dirty short edit`, `intro dirty`, `ck cut`,
`ck intro`, `ck quantized edit`, `hype intro`, `dj outro`, `redrum`, `redub`,
`ultimix`, `x-mix`, `xtendz`, `xtendamix`, `mixed cut`, plus video noise
(`official video`, `official audio`, `lyric video`, `music video`) that shows up in
Soulseek filenames ripped from YouTube.

Also add, as an early title pass:

- trailing ` - remaster(ed)` with optional year (`- 2011 Remaster`, `- Remastered 2011`)
- trailing edition suffixes (`… deluxe|anniversary|collector's|expanded edition`)
- bracket unification `[ { <` → `(` before parenthetical stripping, so
  `[Radio Edit]` and `{Clean}` behave like parens (normalizeTitle already strips
  `[...]` but the remix-fallback path in fuzzy.ts only sees `(...)`)

### 2. Artist tokenization (any-shared-artist matching)

`normalizeArtist` treats the artist string as one blob; the containment floor (0.7 in
`artistSimilarity`) only saves the simple "Artist feat. Other" case. Lexicon splits
into tokens on ` and `, ` & `, ` feat. `, ` ft. `, ` vs. `, `, `, ` / `, ` X `,
sorts them, and matches on *any shared token* — which handles reordered collabs
("Artist A, Artist B" vs "Artist B & Artist A") and Spotify's comma-joined artist
list vs a filename crediting only the primary artist.

- Add `artistTokens(s): string[]` to normalize.ts (split, per-token cleanup, sort).
- Also strip `dj ` / `mc ` prefixes per token (Lexicon does; we don't).
- In `artistSimilarity`: score = max(current blob similarity, token-overlap score);
  a shared exact token should floor at least as high as the containment floor.
- Careful with ` X ` (case-sensitive separator; don't split "X Ambassadors") and
  keep bg37's single-char collapse ("E T A" → "eta") running per token.

### 3. Exact-match fast path + artist-token index for library-wide matching

Lexicon's strict mode buckets the library by artist token and only compares titles
within a bucket; its fuzzy mode still gates title search on artist survivors. Our
Spotify → Lexicon sync scores every source against every candidate. Add a cheap
pre-pass in `src/matching/composite.ts` (or the lexicon match call site):

1. Build `Map<artistToken, candidate[]>` once per sync.
2. Exact hit = shared token + equal fully-normalized titles → score 1.0 / high
   confidence, skip fuzzy.
3. Fuzzy scoring runs only against candidates sharing ≥1 artist token (fall back to
   full scan when the source artist is empty/unknown, mirroring the artistUnknown
   handling in fuzzy.ts).

This is a precision *and* a throughput win for large libraries; behavior for
Soulseek-context matching (small candidate lists, path-derived artists) is unchanged.

## Non-goals

- Dropping duration/album/ISRC signals to mimic Lexicon — they're our edge (bg54
  added the duration conflict gate; keep it).
- Fuse.js or n-gram scoring — Jaccard + Damerau-Levenshtein already covers this.

## Key files

- `src/matching/normalize.ts` — blacklist, title passes, `artistTokens`
- `src/matching/fuzzy.ts` — artist token similarity, fallback chain
- `src/matching/composite.ts` — exact-match fast path / candidate pre-filter
- `docs/lexicon-matching.md` — reference for rules being ported

## Tests

- Title: each new descriptor phrase stripped mid-string and trailing; remaster/
  edition suffixes; `[Radio Edit]`/`{Clean}` equal to `(Radio Edit)`/`(Clean)`;
  "50 Cent"-style numeric artists survive (bg49 regression).
- Artist: reordered multi-artist matches ("A, B" vs "B & A"); primary-artist-only
  filename vs full Spotify credits; "X Ambassadors" not split; "DJ Snake" vs "Snake".
- Fast path: exact normalized pair short-circuits to 1.0; token pre-filter never
  drops a match that full-scan fuzzy would have accepted ≥ review threshold
  (property-style test over a fixture set); empty-artist source falls back to full scan.
- Run the existing matching suite — thresholds and weights must not shift for
  current fixtures.
- Once bg58's eval harness exists, include its precision/recall diff with every
  change here.
