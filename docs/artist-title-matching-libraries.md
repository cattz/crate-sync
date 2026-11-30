# Artist – Title matching: libraries, prior art, stage-1 bench (tq7s)

Question: is there existing work (libraries, other tools' rules) that matches
"Artist - Title" better than our own matcher? Plan in three stages:
**1) filenames only** (this document, measured) → **2) tags** → **3) audio
fingerprint** (outlined at the end).

Short answer: **no library beats `src/matching/` at telling one song from
another**. There is one real improvement, which no library offers: **treating
the version (remix / extended / edit / live) as a field to compare, not as
noise to strip**.

## 1. Libraries

| Library | Language / licence | Status (Nov 2026) | What it gives us |
|---|---|---|---|
| [rapidfuzz](https://github.com/rapidfuzz/RapidFuzz) | Python/C++, MIT | 3.14.6, active | `ratio`, `token_sort_ratio`, `token_set_ratio`, `WRatio`, `process.cdist` (fast all-pairs). The Python default. |
| [jellyfish](https://codeberg.org/jpt/jellyfish) | Rust/Python, MIT | 1.3.0, active | Levenshtein, Jaro-Winkler, phonetic. Used by beets. |
| [textdistance](https://github.com/life4/textdistance) | Python, MIT | 4.6.3 (2024) | 30+ algorithms, slow. For experiments only. |
| python-Levenshtein | GPL-2.0 | wrapper over rapidfuzz | Use rapidfuzz directly. |
| [fuzzball.js](https://github.com/nol13/fuzzball.js) | JS, MIT | active | fuzzywuzzy port (`token_set` etc.) if we wanted it in TS. |
| [Fuse.js](https://github.com/krisk/Fuse) | JS, Apache-2.0 | 7.5.0 | List search (Bitap). Not for pair scoring. Declared in `package.json` but never imported. |
| [lb-matching-tools](https://github.com/metabrainz/listenbrainz-matching-tools) | Python, GPL-2.0 | 2024.1.30 | ListenBrainz `MetadataCleaner`: brackets, feat., dash. **Drops `(Extended Mix)`, `(Radio Edit)`** as junk. |
| [mediafile](https://github.com/beetbox/mediafile) / [mutagen](https://github.com/quodlibet/mutagen) | Python, MIT / GPL-2.0 | active | Tag reading (stage 2). crate-sync already has `music-metadata` in TS. |
| [anyascii](https://github.com/anyascii/anyascii) / [Unidecode](https://github.com/avian2/unidecode) | ISC / GPL-2.0 | active | Accent folding. anyascii if GPL matters. |
| [splink](https://github.com/moj-analytical-services/splink) / [dedupe](https://github.com/dedupeio/dedupe) | Python, MIT | 5.0 / 3.0 | Probabilistic record linkage (learned weights, blocking). Only worth it with several fields (stage 2+). |

**No maintained "Artist - Title (X Remix)" filename parser exists** in Python
(the closest are the Ruby gem `track_parser` and the Rust crate `song_parse`;
guessit is for video only).

## 2. Prior art: rules from other tools

| Tool | How it decides | What to keep | What to avoid |
|---|---|---|---|
| **spotDL** `utils/matching.py` (MIT) | Slug, word-sorted `ratio`. −15 per "forbidden word" (remix, live, acoustic, instrumental, cover, karaoke…) the query doesn't have. Gates name ≤60 / artist <70. avg(artist, name). Duration `100·exp(−0.1·Δs)`. | Penalising unrequested versions. Artist join words (feat, ft, x, vs, with, and). | Requires **every** credited artist: zeroes good files when the file names only the main artist. |
| **sldl / Sockseek** `FileConditions.cs` (AGPL) | No score: boolean flags sorted lexicographically (strict title > fuzzy title > strict artist > fuzzy artist > no unrequested version > quality). "Strict" = substring on word boundaries. | "Identity before quality" ordering for choosing among copies. `RemoveFt`. | Falls apart with `feat.` in the filename or a version on the Spotify side. |
| **ListenBrainz** `mbid_mapper.py` (GPL) | `prepare_query` + "detune" (cut at `( [ feat - , &`). Tiers by **absolute** Levenshtein distance (0 / ≤2 / ≤5). | Highest precision of all (0.965). | Absolute distance: too strict with multiple artists and long titles. |
| **beets** `autotag/distance.py` (MIT) | Levenshtein / max length. Parts that only weigh a fraction: `the` 0.1, feat 0.1, `()` 0.3, `[]` 0.3, `pt.` 0.2. Weights title 3, artist 2, length 2. | Partial weighting of brackets instead of deleting them. `x, The` → `the x`. | — |
| **Picard** `similarity.py` (GPL) | Best word-pair match (>0.6 consumed, unmatched words penalised 0.4). Weights title 22, artist 6, length 8. | Not measured (GPL, tied to Qt). | — |

## 3. Stage-1 bench (filenames only)

Code: `research/match-bench/` (`uv run python bench.py`, `uv run pytest`).
Full output: `research/match-bench/results/summary.md` (deterministic: two runs
give the same file).

**Corpus**: bg88 backtest truth (`data/backtest/20261127`): pairs of
(expected Spotify track, Soulseek path) with a verdict, gold + silver.
- `kind=score` is excluded because it holds the current matcher's own verdicts
  (circular) and label noise. Example: `Ladytron - Seventeen (Soulwax Remix).flac`
  is marked bad for "Ladytron - Seventeen (Soulwax Remix)".
- That leaves **600 good / 8,833 bad**, split 50/50 by track id. Thresholds are
  chosen on the tune half and measured on the test half.
- Each scorer sees **only the path**. The structured scorers get the same
  readings of the path as production (a faithful port of
  `trackInfoCandidatesFromFilename`), so the only thing that varies is the
  scoring.
- **Baseline** = production `rankPathCandidates` + `FuzzyMatchStrategy`
  (soulseek), with no duration.

| # | Scorer | AP | AP identity | F1 | Accepts "same song, other cut" (`duration`) | Accepts good files |
|---|---|---|---|---|---|---|
| 8 | **DJ parser** (version compared) | **0.900** | 0.963 | 0.849 | 0.686 | 0.956 |
| 5 | beets `string_dist` port | 0.869 | 0.917 | 0.816 | 0.627 | 0.874 |
| 4 | spotDL port | 0.838 | 0.867 | 0.857 | 0.331 | 0.854 |
| 6 | ListenBrainz mapper | 0.801 | 0.834 | 0.837 | 0.068 | 0.741 |
| 2a | rapidfuzz `token_set_ratio` | 0.791 | 0.909 | 0.808 | 0.619 | 0.942 |
| 3 | lb-matching-tools + rapidfuzz | 0.772 | 0.939 | 0.828 | 0.508 | 0.857 |
| 0 | **crate-sync (baseline)** | 0.747 | **0.965** | 0.817 | 0.771 | 0.908 |
| 8b | DJ parser **without** version | 0.711 | 0.965 | 0.815 | 0.941 | 0.959 |
| 2b | rapidfuzz `token_sort_ratio` | 0.689 | 0.766 | 0.663 | 0.331 | 0.667 |
| 7 | sldl flags | 0.578 | 0.643 | 0.728 | 0.203 | 0.646 |
| 1 | rapidfuzz `WRatio` | 0.319 | 0.392 | 0.473 | 0.271 | 0.347 |

- **AP** is the area under the precision-recall curve on the test half.
  **AP identity** is the same without the `duration` rejections, which are the
  same song in another cut and usually look identical by filename. AP identity
  measures only "is it the same song?".
- The "Accepts" columns are measured at each scorer's F1 threshold. Every
  scorer rejects ≥99% of `tag-contradiction` (same title, another artist).

### Findings

1. **Identity: our matcher is already the best (AP id 0.965).** No library or
   port beats it. Swapping it for rapidfuzz or similar would gain nothing in
   accuracy.
2. **The version is the gain.** The baseline gives **1.0** to `Jazzmin (Extended
   Mix)`, `Thousand Miles (Andres Campo Remix)`, `Debora (Live)` when Spotify
   asks for the plain version. It strips the descriptor and the title is then
   identical. Comparing the version as a field (option 8 vs its ablation 8b)
   raises AP **0.711 → 0.900** without touching identity (0.965 → 0.963).
   *In production the slskd duration catches some of these cases; this bench
   doesn't measure how much.*
3. **Off-the-shelf cleaners hurt DJs.**
   - lb-matching-tools discards `(Extended Mix)` and `(Radio Edit)` as junk.
     `(Soulwax Remix)` survives only because the remixer's name leaves enough
     letters.
   - spotDL only penalises words the query lacks (good), but its list has no
     extended/edit/radio and it doesn't compare remixers (any remix is the
     same remix to it).
4. **Pitfalls measured:**
   - `WRatio` / `token_sort_ratio` on the full path are useless (AP 0.32 / 0.69).
   - `token_set_ratio` on artists scores **100 when one side's words are a
     subset**: a folder called `Music` matches "Paris Music" or "Stage: Soul
     Music". Don't use it for artists.
5. **Errors no scorer fixes at stage 1:**
   - Near-identical artist names (`Démira` vs `Emika - Fountain`). Every scorer
     accepts it.
   - Same song in another cut with nothing in the filename (`White Rabbit`,
     `Flat Beat`).
   - Both need stage 2 (tags, duration) or stage 3.
6. **Gap in the path reader (production too)**: 14 of 600 good files (2.3%)
   use `_`/`-` with no `" - "` (`02-deviot-wait_here.flac`,
   `Carlos_Torre-Old_School_Original_Mix_…`), so no reading separates the
   artist from the title.

### Caveats

- **The DJ parser (8) was iterated while looking at errors** (three rounds,
  partly on the test half). The ports (3–7) were not tuned, so 8 is
  optimistic against them. The ablation 8b-vs-8 shares the same bias, so the
  version gain stands.
- **Truth bias**: the corpus only contains files the matcher once downloaded,
  so it has no easy negatives. Silver `good` labels have some noise (e.g.
  `OKAMOTO'S_4EVER_09_Where Do We Go` accepted for Lucky Moon).
- Top-1 (best file per track) only has **29** tracks with both a good and a
  bad file: not conclusive (see `summary.md`).
- The `matcher:backtest` sanity check planned at the start doesn't apply: it
  measures pipeline outcomes (wrong downloads, solved tracks) on gold, with
  duration. The magnitudes aren't comparable to this bench's per-pair AP.
- Simplified ports: spotDL without fixup1/2 (YouTube) or album/duration;
  ListenBrainz without its Typesense retrieval; sldl with the main artist only.

## 4. Recommendation

1. **Keep `src/matching/`** as the engine. Don't adopt a fuzzy library in TS for
   accuracy.
2. ~~Version-aware title (9vp2)~~: **measured in the pipeline, not
   enabled.** See section 4b.
3. **Small bean: path reader** that also splits `Artist-Title` with `_`/`-`
   when there's no `" - "`.
4. **DJ-Permanente scripts**: the ~9 copies of normalisation (`difflib`,
   `norm`, `flat`…) should either call crate-sync (as the Vado `.mts` scripts
   already do) or share one module (`djparse.py` + rapidfuzz). Not both.

## 4b. Pipeline check: `matcher:backtest` (9vp2)

The version factor is ported to TS (`src/matching/version.ts`, opt-in
`versionAware`) and replayed as a backtest strategy (snapshot 20261127,
gold+silver, `--split holdout`):

| Strategy | History: wrong downloads | History: solved | Full responses: wrong | Full: solved |
|---|---|---|---|---|
| baseline | 184 | 287/291 | 17 | 15/16 |
| version-aware | 184 | 287/291 | 17 | 15/16 |
| min-score-0.65 | **36** | 279/291 | **11** | 15/16 |

- **As a reordering, the version factor changes nothing in the pipeline.**
  Production has no minimum score: it downloads every match ≥ 0.3, in rank
  order, until one passes validation. A penalty only helps when it puts a bad
  cut behind a good one in the same search response, which is rare (17 of
  1,478 episodes change). The stage-1 AP measured separation against one
  global threshold, a decision production never makes.
- **The version still matters: 160 of 639 wrong downloads** in the history
  episodes are another version than the one asked for (remix for the
  original, studio for acoustic/live, extended for plain). The factor avoids
  only 9 of them: most of these tracks had only the wrong version in the
  results, so a reordering still downloads it. Stopping them means *not*
  downloading, which is a per-track call, not a score tweak. Chosen instead
  (iva7): download it as a **stand-in** and keep searching weekly, version
  strict, for the requested one; when that arrives the playlist match moves
  to it and both files stay. Live DB at rollout: 144 stand-ins searching, 5
  skipped (ISRC says same recording), 1 already resolved.
- **The good labels are not hiding wrong versions.** 599 of 600 good labels
  come from automatic tag validation (same version-blind normalisation), but
  only 16 name another version, and almost all of those are confirmed by ISRC
  or a duration within a few seconds (Spotify titles that omit "Daft Punk
  remix", a DJ-pool "Clean Radio Edit"). A version gate would lose them.
- **That threshold is the real lever.** A minimum score of 0.65 cuts wrong
  downloads by 80% on the holdout history, at the cost of 8 of 291 solved
  tracks. With the gate in place the version factor still doesn't help:
  baseline at 0.65 beats version-aware at any threshold for the same number
  of solved tracks. On the tune half the full responses lose 7 of 32 solved
  tracks, so check that before shipping (bean 4zls).
- The `versionAware` option and the strategies stay so this is reproducible.
  Revisit at stage 2, when the version can also come from the tag title.

## 5. Next stages (not measured)

**Stage 2: tags.**
- Corpus ready: `files.jsonl` (4,428 files with tags, duration and
  fingerprint) and `vado-labels.json` (673, old tags vs Spotify).
- Exact key: ISRC (`TSRC`). Duration: spotDL `exp(−0.1·Δs)` or beets
  (10 s grace, linear up to 40 s).
- Version from the tag title with the same parser. BPM/key only as tie-breaks.
- When there are several valid copies: sldl ordering (identity, then quality).
- Read tags with `music-metadata` (TS, already in use) or `mediafile` (Python).
- splink only if we want to learn weights across Spotify + Lexicon + files.

**Stage 3: fingerprint.**
- crate-sync already calls `fpcalc` + AcoustID. The cheap step is to compare
  Chromaprints **locally** (bit error rate between aligned fingerprints, with
  offset tolerance for extended vs radio edits), only on pairs still ambiguous
  after stage 2.
- [Olaf](https://github.com/JorenSix/Olaf) / [Panako](https://github.com/JorenSix/Panako)
  (AGPL) handle fragments and tempo changes.
- dejavu and audfprint are abandoned.
