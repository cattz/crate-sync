# Matching Engine Changelog

Every behavioral change to the matching engine gets an entry here: what
changed, why (the concrete failure case that motivated it), what we expected,
and — filled in after the fact — what actually happened. Matching is tuned
back and forth; this log is how we avoid re-trying failed ideas and
re-breaking fixed cases.

**Protocol for every matcher change:**
1. Before: `mise run matcher:eval` — record fixes/regressions baseline.
2. Make the change; add the motivating case(s) to the corpus if absent
   (review decisions auto-label; `mise run labels:backfill` for history).
3. After: `mise run matcher:eval` — record the delta in the entry.
4. Field audit when tags/files are involved: `mise run tag-scan`.
5. Update the entry's **Observed** section once real-world evidence lands
   (days later is fine — that's the point of the log).

Statuses: **active** · **reverted** · **superseded by X** · **proposed**.

---

## 2026-12-26 — Strict rules for playlist repair (cm6n)

- **Change**: Spotify → Spotify repair uses `src/matching/repair-match.ts`
  instead of its own title-OR-artist score. A match needs the same title, a
  shared artist, the same version (`versionFactor` >= 0.95) and at most 10 s of
  length difference; otherwise it is "review" with reasons, or nothing. Tags
  are read with the bg82/bg89 interpretations plus ripper names. The scored
  matcher is untouched (`editSimilarity` is now exported).
- **Motivation**: in a 4-playlist trial (89 local tracks) the old rule took
  Petula Clark's "Downtown" for Peter, Bjorn & John's and another song by The
  Enemy for "This Song", and missed tracks with the artist inside the title.
- **Expected**: no wrong song accepted without review; more tracks found.
- **Eval**: `matcher:eval` before and after identical (false positives 15271,
  fixed 11913; good 1020, kept 1005), as expected.
- **Observed**: same 89 tracks: 59 matches (47 of the old rule's 68 picks met
  title, artist and length), 19 review, 11 not found; no wrong song among the
  59 on reading the list. Not checked by ear.
- **Status**: active.

## 2026-11-30 — Weak path-only passes are not placed (bg92)

- **Change**: `verifyDownload` fails a pass that would be `suspect` with method
  `path` (near threshold, tags disagree, artist unknown, or no tags without
  the artist in the path) instead of placing it. Still placed as suspect:
  untagged files whose path names the artist. Soulseek only; local sources
  unchanged.
- **Motivation**: bg88 audio audit of the 2026-11-27 snapshot: of 69
  `suspect:path` placements with an audio verdict, 54 were another recording
  (e.g. "Jasno Swarez - 360" placed from Charli xcx's `01 360.flac`).
- **Expected**: on the audited set 54 wrong placements avoided, 8 right files
  lost (those tracks rotate to the next candidate). Bar agreed 2026-11-30:
  library-only rules need >= 1 wrong avoided per right file lost; other rules
  >= 3 per right file lost and <= 2% fewer tracks resolved.
- **Eval**: `matcher:eval` before and after identical (false positives 15255,
  fixed 11912; good 944, kept 930), as expected: it scores pairs, not
  validation verdicts. Evidence is `matcher:backtest -- --audit`.
- **Observed**: pending the next snapshot.
- **Status**: active.

## 2026-11-29 — Artist alias table (bg84)

- **Change**: `artist_aliases` table (migration 0021, seeded with 9 aliases from
  the Vado legacy tags), loaded by `getDb()` into `setArtistAliases()` in
  `src/matching/normalize.ts`. `normalizeArtist` rewrites a normalized alias to
  its canonical name (whole word, so collab credits work); `artistTokens`
  inherits it. CLI `crate-sync aliases list|add|remove`. matcher-eval reads the
  DB table in every mode and `--pin` / `--export-fixture` snapshot it as
  `artistAliases`, which the vitest invariants replay.
- **Motivation**: Vado corpus losses on renames/abbreviations (`OMD`, `Cansei
  De Ser Sexy`, `Terence Trent D'Arby`, `A3`, `Carter USM`).
- **Expected**: those recovered; no other movement.
- **Observed (eval)**: Vado good 625 → 634 of 646, fooled 5 → 5, newly bad 0.
  DB corpus fooled 3345 → 3343, good 929/943 unchanged, newly bad 0.
- **Status**: active.

---

## 2026-11-29 — Library-tag readings: artist in title, ID3v1 truncation, studio over live (bg89)

- **Change** (`src/matching/tag-candidates.ts`, `fuzzy.ts`):
  - `artistInTitleInterpretations`: when a real artist field is not the
    performer (playlist/compiler name: `JMFH`, `David Holmes`, `NOW 1995`) or
    repeats in the title (`Depeche Mode | Depeche Mode - 69 - Just Can't`,
    glued `El Hombre Burbuja-kill the mos`), read "Artist - Title" from the
    title; also strips `-easymp3s` / `-Uf` / `.mp3`. Counts only with artist
    sub-score ≥ 0.85.
  - `untruncatedTitle`: a 29–30 char raw title whose reading is a prefix of the
    source title (`rockit m` → "Rockit Miss USA") is read as the full title;
    same artist ≥ 0.85 gate.
  - Both are **Lexicon context only**.
  - Ordering near-tie: a live candidate (live/unplugged/city limits/peel
    session) sorts 0.03 lower unless the source asks for live. Scores unchanged.
  - Placeholder regex tolerates a lost accent (`Nuevo int rprete`).
- **Motivation**: ~23 of the 44 good matches still lost on the Vado corpus;
  Josh Rouse "It's The Nighttime" picked the ACL live cut (1.00, exact title)
  over the studio one (0.98).
- **Expected**: Vado recovers most of those; DB corpus unchanged.
- **Observed (eval)**: first run applied the readings in every context: DB
  fooled 3345 → 3346 (Soulwax `Ladytron - Seventeen (Soulwax Remix)` from the
  mixed *Most Of The Remixes*, a post-download FP only duration separates).
  Restricted to Lexicon: Vado good 602 → 625 of 646, fooled 5 → 5, newly bad
  0; DB corpus identical (good 929/943, fooled 3345), newly bad 0. The live
  near-tie is ordering only and not measured by matcher:eval.
- **Status**: active.

---

## 2026-11-29 — Swapped artist/title reading (bg83)

- **Change**: `swappedInterpretation()` in `src/matching/tag-candidates.ts`;
  `FuzzyMatchStrategy.match` scores the inverted reading of a candidate
  (`Charmless man | Blur`) next to the tag as-is. Pre-filter: the candidate's
  artist must share a content word with the source title AND its title one with
  the source artist, so the extra scoring stays rare. A swapped result only
  counts when title AND artist sub-scores are both ≥ 0.85
  (`breakdown.interpretation = "swapped"`).
- **Motivation**: 8 good matches lost on the Vado corpus were inverted tags.
- **Expected**: those recovered; nothing else moves (the pre-filter and the
  double 0.85 gate keep it from creating new collisions).
- **Observed (eval)**: Vado fixture good 595 → 602 of 646, fooled 5 → 5, newly
  bad 0. DB corpus identical (good 929/943, fooled 3345), newly bad 0.
- **Status**: active.

---

## 2026-11-27 — Never offer karaoke/tribute versions for a real recording (bg85)

- **Change**: `isSoundalike()` in `src/matching/tag-candidates.ts` (karaoke, "in
  the style of", "originally performed", "made famous", tribute band/to,
  soundalike, "80's All Stars", AVID All Stars; artist, title or album).
  `FuzzyMatchStrategy` skips a soundalike candidate when the source is not one.
  One-way on purpose: a karaoke track in a Spotify playlist may still resolve to
  the original.
- **Motivation**: catalog search returns soundalikes that score 0.73–0.82 on
  title + artist (`AVID All Stars | Take Your Mama Out (In The Style Of Scissor
  Sisters)`); a tribute-album tag (`A Tribute To Ramones`) was auto-accepted as
  the Ramones original.
- **Expected**: those false positives rejected; no recall loss.
- **Observed (eval)**: tried symmetric first (soundalike only matches
  soundalike): DB corpus fooled 3347 → 3331 but 1 good lost (karaoke playlist
  track → Tego Calderón original, verified download). One-way: DB fooled 3347
  → 3345, good 929/943 unchanged, newly bad 0. Vado fixture (soundalike labels
  re-exported in search direction, tribute tag relabelled false_positive):
  fooled 8 → 5, good 595/646, newly bad 0.
- **Status**: active.

---

## 2026-11-27 — Re-read placeholder-artist tags as "Artist - Title" (bg82)

- **Change**: new `src/matching/tag-candidates.ts`. When a candidate's artist
  is empty or a compilation placeholder (`isPlaceholderArtist`, moved here from
  download-service and extended: `(Unknown)`, `Unknown Artist`, `Intérprete
  desconocido`, `Nuevo intérprete (N)`), `placeholderInterpretations` parses
  the title (`06 - Wham - Wake Me Up….mp3`, `Nirvana - 04 - Rape me`) into
  artist + title, dropping track numbers and audio extensions.
  `FuzzyMatchStrategy.match` scores the parsed reading next to the tag as-is,
  keeps the best, reports it against the original candidate and marks
  `breakdown.interpretation = "parsed-title"`. Applies to every context.
- **Motivation**: 60 of the 96 good matches the matcher lost on the Vado
  legacy-tag corpus (bg87) had the real artist inside the title.
- **Expected**: Vado corpus recovers most of those 60; no change on the DB
  corpus, whose candidates are Soulseek paths (already parsed) and clean tags.
- **Observed (eval)**: Vado fixture: good kept 551 → 596 of 647, false
  positives fooled 8 → 8, newly bad 0. DB corpus (16402 labels): identical
  (good 929/943, fooled 3347/15255); 7 fooled labels re-attributed from
  unknown-artist to string-collision. Not recovered: playlist names used as
  artist (`JMFH | Just Jack - …`), which are not generic placeholders.
- **Status**: active.

---

## 2026-11-27 — Artist-unknown candidates need artist evidence in the path (bg79)

- **Change**: new `rankPathCandidates()` in `src/matching/filename-candidates.ts`,
  used by `DownloadService.rankResults` and the eval replay. A path-derived
  candidate scored as artist-UNKNOWN (basename has no artist, e.g.
  `01 - Changes.flac`) now only survives when the remote path mentions the
  expected artist somewhere (`pathHasArtistEvidence`: any collaborator,
  whole-name match on word boundaries, `@@share` prefix ignored). Artist-known
  candidates are unaffected. `labels:backfill` also emits `confirmed_good`
  search-time labels from soulseek downloads that passed verification, and the
  eval counts a ranking label as regressed when no candidate survives.
- **Motivation**: after the 2026-11-27 outage almost every completed download
  was a same-titled song by another artist (SAARLOOS "Changes" → Bowie's,
  Million Miles "Honey" → Coelho's). The `title-only` search fallback returns
  those files, the folder-artist candidates are gate-rejected, but the
  artist-less fallback candidate passed at 0.5 artist score. 8354 of 8399
  tag-contradiction rejections replayed as still accepted that way, ~22 wasted
  downloads per affected track. An "artist title" query can only return paths
  containing the artist words, so requiring evidence costs those nothing.
- **Eval delta** (same corpus, veto off → on): false positives 15255 —
  fooled 11825 → 3347 (fixed 3430 → 11908). Search-time labels alone: fooled
  9228 → 746. Confirmed good 943 — regressed 5 → 14: the 9 new ones are
  verified soulseek downloads (of 882) whose path has no artist at all
  (compilation rips, e.g. `Various Artists - Future Nu Disco Classics…\10 - Une
  Touche De Funk.mp3`, or non-Latin artist spellings).
- **Expected**: far fewer download→reject→rotate cycles; tracks only available
  as artist-less compilation rips go to the wishlist instead of downloading.
- **Known gaps**: (1) ~1% of historically good sources are now skipped; a
  duration-corroborated exception could win them back but can't be measured
  yet (labels carry no slskd `length`). (2) 402 search-time labels are still
  accepted as `string-collision`: a folder name weakly similar to the artist
  clears the 0.3 artist gate (e.g. folder `Various` vs `SAARLOOS` = 0.5).
  (3) Takes effect on the next server restart.
- **Observed** (2026-11-27, hour before vs hour after the 13:58 UTC restart):
  downloads initiated 403 → 252; failed validation 301 → 51 (75% → 20% of
  initiated); tag-contradiction rejections 222 → 30, score rejections 70 → 19;
  validation passed 2 → 33; completed 7 → 37. Winning search strategy
  flipped from title-only 85 / full 3 to title-only 29 / full 64. Not a
  controlled comparison: the "before" hour was draining rotations queued
  during the mount-drift outage, and the "after" hour includes ~2,000
  re-queued "Fruittuin van west" searches (paused at ~14:50 UTC), which are
  mainstream tracks that `full` finds easily. The 30 remaining
  tag-contradictions are the bg81 class or need a look.
- **Status**: active

---

## 2026-11-27 — Eval corpus gains the search-time ranking view (bg80)

- **Change**: corpus/harness only — no matcher behavior change.
  `labels:backfill` now parses `Tag contradiction` rejections (previously
  skipped) and emits a second, **search-time** label per rejection
  (`context: soulseek`, candidate carries the remote `path` + `reasonKind`).
  `evalCorpus` replays those through `trackInfoCandidatesFromFilename` (moved
  to `src/matching/filename-candidates.ts`, the exact parser
  `rankResults` uses) with the soulseek matcher; ranking accepts any surviving
  candidate, so the threshold is 0. Score rejections within 0.15 of the
  validation threshold get no ranking label (possible false negatives, e.g. a
  remaster at 0.47).
- **Motivation**: backfilled labels were built from the file's tags — the
  evidence validation already used to reject them — so replaying them always
  read "fixed" and said nothing about the real failure: ranking picking the
  wrong file from its path. Found during the 2026-11-27 mount-drift outage,
  when almost every completed download was a same-titled song by another
  artist (bg79). Only 151 of ~11.2k persisted rejections were in the corpus.
- **Eval delta** (baseline shift, not a quality change): 3137 → 15486 labels.
  Before: FP 3056 (753 fixed / 2303 fooled), good 61 (56 kept / 5 regressed).
  After: FP 15221 (3423 fixed / 11798 fooled), good unchanged. New backfill
  labels: 3299 post-download (2771 fixed) + 9201 search-time — tag-contradiction
  8374 (**8329 fooled via `unknown-artist`**), score 623 (592 unknown-artist),
  duration 204 (all fooled; 154 via remix/dj-strip).
- **Expected**: a measurable target for bg79. The unknown-artist number says
  the wrong-artist picks are not a scoring problem: the path parser pushes an
  artist-less fallback candidate whenever the basename lacks an artist, and
  that fallback survives even when the folders name a different artist.
- **Caveats**: labels are verifier verdicts, not human ground truth. Replay
  has no slskd `length` for tag/score labels (duration scored as unknown),
  and uses preset soulseek weights rather than configured ones. The vitest
  fixture was not re-exported (it would grow ~5×).
- **Observed**: bg79 landed the same day using this corpus as its target; see the entry above.
- **Status**: active

---

## 2026-08-06 — Near-miss parking requires title evidence (bg76)

- **Change**: new `matching.nearMissTitleFloor` (default 0.6) enforced by a
  shared `qualifiesForReviewParking()` predicate at all three near-miss
  parking sites in sync-pipeline and in the Revalidate rescore. Scores at or
  above `notFoundThreshold` (genuine proposals) are unaffected; in the
  near-miss band [nearMiss, notFound) the TITLE sub-score must clear the
  floor to park for review. Missing breakdown → score-only behavior.
- **Motivation**: the review queue hit 3,129 pending after the Aug-2 bulk
  re-match. Revalidate with the bg63 artist gate cleared only 619; analysis
  of the 2,363 surviving near-misses showed 93% had title similarity < 0.55
  (1,410 at ~0.3 — plainly different songs) and 72% were paired against
  blank-artist Lexicon tracks whose 0.5 artist neutral bypasses the artist
  gate by design. High duration similarity (weight ~0.29 after album
  redistribution) was carrying junk into the band. Only ~150 rows had
  title ≥ 0.6 (62 exact) — the actual rescue candidates the feature exists
  for.
- **Expected**: near-miss review queue shrinks to the ~150 genuine
  candidates; future re-matches park an order of magnitude fewer rows.
  Tracks no longer parked fall to not_found and enter the normal
  search/download path.
- **Eval**: before AND after: 60 confirmed good / 55 kept / 5 regressed,
  diff 0/0 — zero delta, as expected (parking is downstream of scoring;
  the eval corpus measures scoring).
- **Observed**: retroactive rescore run 2026-08-06 (one-off script, same
  code path as Revalidate — the running server predated the floor):
  **2,453 checked, 2,213 auto-rejected**. Review queue: 3,129 → **297**
  pending; the surviving near-miss band is exactly the **150** title ≥ 0.6
  rows the analysis predicted (62 exact-title among them). The released
  tracks queued ~2.2k search jobs (deduped per track) — local sources
  absorb the fast ones, Soulseek throttling paces the rest, wishlist
  catches the misses. Long-term effect on re-match parking volume still to
  be observed.
- **Status**: active.

## 2026-08-03 — Multi-source epic: candidate generation moved behind TrackSource (ms01–ms04)

- **Change**: structural, intended zero-delta. Soulseek candidate generation
  and ranking now flow through `SoulseekSource` → `AcquisitionService.searchSource`,
  but both delegate to the same `DownloadService.searchAndRank` /
  `FuzzyMatchStrategy` code as before; `AcquisitionService.rankCandidates`
  preserves the order of pre-scored (source-ranked) candidate lists so the
  bucketed uploader-quality tie-breaks (bg50) survive the indirection.
  Validation policy stays in `DownloadService.verifyDownload` untouched.
  Rejection contexts were unified (`soulseek_download` merged into
  `source_acquisition`, migration 0019) — same keys, one namespace, so
  rejection filtering behavior is identical.
- **Motivation**: complete the multi-source epic (configurable source
  priority; local libraries before Soulseek) without rewriting battle-tested
  matching/validation code.
- **Expected**: no matching behavior change at all.
- **Eval**: before (baseline 2026-08-03): 60 confirmed good / 55 kept /
  5 regressed, FOOLED set stable. After ms04: diff vs baseline —
  newly bad 0, newly good 0. Zero delta confirmed.
- **Observed**: _pending real-world runs._
- **Status**: active.

## 2026-08-02 — Artist-reject gate wired into Lexicon matching (bg63)

- **Change**: `MatchingConfig` gains `artistRejectThreshold` (default `0.3`,
  same value soulseek/post-download already hardcode), threaded through
  `createMatcher` → `sync-pipeline.ts`'s three Lexicon matcher constructions
  and `local-source.ts`'s `MATCH_CONFIG`. `FuzzyMatchStrategy` already had the
  gate mechanism (added for soulseek) — candidates with both artists known
  and artist score below the threshold are skipped entirely, before scoring.
  It was simply never wired up for the Lexicon context. Also wired
  `evalCorpus` (`src/matching/eval.ts`) to apply the same 0.3 default so the
  harness measures what production actually does.
- **Motivation**: the Review queue's "near miss" band (score
  `[nearMissThreshold, notFoundThreshold)` = `[0.5, 0.65)`, bg45) was full of
  same-title/unrelated-artist pairs a human instantly rejects — e.g. "I'm
  Yours" by Miami Funk Machine vs. "I'm Yours" by Angus & Julia Stone (63%),
  "Suedehead" by Morrissey vs. "Ironic" by Alanis Morissette (54%), several
  Stone Roses/wrong-song pairs. Root cause: the Lexicon scorer is a pure
  weighted sum (title 0.3, artist 0.3, album 0.15→redistributed, duration
  0.25) with no artist veto, so an exact title match alone is worth ~35% of
  the score — 70% of the way to the 0.5 near-miss floor — regardless of how
  wrong the artist is. The corresponding gate existed for
  soulseek/post-download (added alongside bg49) but `MatchingConfig`
  structurally had no field for it, so it could never reach the Lexicon path.
- **Eval delta** (`mise run matcher:eval`, 283 labels incl. 77 lexicon-context
  — the live DB now has real lexicon labels the 2026-07-08 fixture snapshot
  didn't; fixture re-exported to pick them up):
  - Before: false positives fixed 72 / fooled 131.
  - After: false positives fixed 111 / fooled 92.
  - **39 newly fixed, 0 newly bad** — no confirmed-good regressions (same 55
    kept / 5 pre-existing regressed, all pre-existing string-collision cases
    unrelated to artist scoring, e.g. exact-title duplicate remixes).
- **Known gap left open**: `artistUnknown` candidates (blank artist field on
  one side — a Lexicon tagging problem, not a scoring one) still bypass the
  gate by design (bg49: "unknown ≠ mismatch") and remain the largest fooled
  cause (51 of 92). The "Michael Jackson - Smooth Criminal" and blank-artist
  "Suedehead"/"Flume" cases from the same review screenshot fall in this
  bucket — a tagging/field-quality issue, not an artist-scoring one; out of
  scope here.
- **Expected**: near-miss review cards for genuinely different artists should
  mostly disappear (they now score below the 0.5 floor and never appear);
  same-song-different-version near misses (the case bg45 was built for) are
  unaffected since they still share a real artist.
- **Retroactive cleanup**: the gate only changes what NEW matcher runs
  produce — existing `pending` rows are never revisited by normal sync
  (matching only writes new rows; a track with an existing pending match
  that no longer finds a qualifying candidate just falls into `notFound`
  with no DB write) or by the old `POST /api/matches/revalidate` (dead-target
  handling only). Added `ReviewService.rescorePendingLexiconMatches()`:
  re-runs the current matcher against every pending Lexicon match and
  auto-rejects the ones that no longer qualify — original method kept (not
  `manual`, so the corpus label correctly attributes the false positive to
  the matcher), a fresh download queued (same as a real reject), matches
  that still qualify left untouched. Wired into `POST /api/matches/revalidate`
  (now always visible in Review, not just when dead targets exist) so this is
  automatically reusable for every future matcher/threshold change, not just
  this one.
- **Observed**: ran against the live DB immediately: 40 pending Lexicon
  matches re-scored, **17 auto-rejected** — including every wrong-artist
  example from the motivating report (Miami Funk Machine/Angus & Julia Stone
  "I'm Yours" 0.63, Junior Sanchez/Vulfmon "Got To Release" 0.52, Moon
  Boots/Young Fathers "Get On Up" 0.58, Stone Roses/Dakar & Grinser "I Wanna
  Be Adored" 0.52, Joy Division/R Plus "Love Will Tear Us Apart" 0.68, and
  11 others). Re-running immediately after found 0 further rejections
  (idempotent, as expected — 23 remaining pending matches all still
  genuinely qualify). Each rejection wrote a corpus label, so the eval
  corpus grew from 283 → 300 labels and fixed false positives from 111 →
  **128/220** (fixture re-exported); this is the rescore mechanism's own
  labels feeding back into eval, not independent verification of anything
  new.
  **2026-08-05 update**: the Aug-2 bulk re-match (run on the pre-gate stale
  server, bg70) parked 2,958 fresh near-misses; a user-triggered Revalidate
  re-scored all 3,129 pendings and the gate auto-rejected **619** (617 low +
  2 review band). The 2,363 survivors were duration-carried pairs against
  blank-artist Lexicon tracks — the documented gate-bypass gap — addressed
  by the bg76 near-miss title floor (see 2026-08-06 entry).
- **Status**: active

---

## 2026-07-13 — Confirm retires sibling pending Lexicon matches (bg61)

- **Change**: `ReviewService.confirm()` and `manualAssign()` now retire every
  *other* pending spotify→lexicon match for the same track when one Lexicon
  link is settled: siblings flip to `rejected` with their **original method
  kept** (never `manual`) and **no corpus label**. That routes them into the
  re-evaluable system-rejected pool — re-proposable on a future re-match if
  their score reaches `notFoundThreshold` — instead of never-re-propose
  user-rejection memory or the false-positive corpus, since the user never
  actually judged those pairs.
- **Motivation**: a track carried a pending fuzzy match from April (Lexicon
  target since deleted — dead-target rows wait for revalidate) *plus* a fresh
  composite match created by re-match (different targetId → separate upsert
  row). Confirming the new one left the stale sibling pending forever; Track
  Detail showed a confusing confirmed+pending pair ("Stardust — Music Sounds
  Better With You").
- **Eval delta**: run 2026-07-13 shows `newly bad: 9 / newly good: 0` vs the
  2026-07-12 snapshot — **all corpus growth, not regression**: 8 labels landed
  between the runs (6 real-world false positives from review rejections), and
  the eval path (`scripts/matcher-eval.ts` → `src/matching/eval.ts`) does not
  import review-service; no scoring code changed.
- **Expected**: pending sibling counts stop accumulating; no matcher behavior
  change. Superseded pairs may legitimately re-enter review later if their
  confirmed alternative is removed and they still score as genuine matches.
- **Observed**: —
- **Status**: active

## 2026-07-12 — Tag/filename disagreement → suspect on download (`f9f52e8`)

- **Change**: `verifyDownload` already scored embedded tags, a remix-split of
  the title tag, and filename/path candidates and passed on the best. Now, on
  a pass, it downgrades to `suspect` (routed to Verify/Review, not rejected)
  when either: (a) the winning evidence is the filename (`method: "path"`) but
  the *present* tags score below threshold against the expected track
  (`tagScore` computed separately), or (b) the file has no title/artist tags at
  all. Correctly-tagged files — incl. album rips with generic filenames — still
  pass cleanly as `method: "tags"`.
- **Motivation**: Lexicon organizes/displays by embedded tags, so a
  right-named/wrong-tagged file passed best-of validation and imported
  mislabeled. Same class the 2026-07-11 tag-scan found (~20/week). User request.
- **Relationship to the proposed veto (below)**: this is the validation-time
  *suspect-flagging* counterweight — it surfaces the class for review but still
  places the file. The proposed veto is stronger: stop the unknown-artist path
  candidate from *winning* in ranking/validation at all. Complementary, not a
  replacement.
- **Eval delta**: none, and none expected — `matcher:eval` replays the corpus
  through `FuzzyMatchStrategy.match` and does not exercise `verifyDownload`
  (verdict/suspect logic downstream of scoring). Confirmed unchanged (72/121,
  53/5). Correct instrument is `mise run tag-scan` (field audit) + the suspect
  queue.
- **Observed**: — (watch the suspect count after the next verify pass).
- **Status**: active.

## 2026-07-13 — Tag-contradiction veto (`d6494c9`)

- **Change**: in `verifyDownload`, when the pass rests on an unknown-artist
  path candidate but the file's embedded tags confidently name a DIFFERENT
  artist, FAIL validation (records a rejection → re-search picks another file)
  instead of placing as `suspect`. "Confidently different" = `artistsConfidently
  Differ` mirrors the matcher's own artist agreement — a shared normalized
  token or one containing the other counts as the SAME artist, so collabs /
  "feat." credits / remix originals never trip it. Placeholder tags (Various
  Artists / VA / compilation) are excluded.
- **Motivation**: tag-scan diff (2026-07-11) found ~20 of that week's downloads
  placed with contradicting tags: "Jasno Swarez — 360" holding Charli xcx —
  360, "José Junior — Dust" holding Fleetwood Mac. Mechanism: the tag candidate
  gate-rejects (artist < 0.3), the path candidate (unknown artist, 0.5) passes
  on title+duration → placed. The suspect flag (`f9f52e8`) surfaced them but
  still placed the wrong file; the veto stops placement.
- **Expected**: kills the same-title/wrong-artist and wrong-folder placement
  class at download time. Recall counterweight is the shared-token/containment
  guard (a credited collaborator with a shared token is not "different") + the
  placeholder exclusion. Residual risk: a legit file mis-tagged as an unrelated
  artist gets rejected — acceptable, since Lexicon reads tags and would display
  it wrong anyway.
- **Eval delta**: none, and none expected — `matcher:eval` runs
  `FuzzyMatchStrategy.match` and never calls `verifyDownload`; the veto is a
  verdict-level decision on tags that aren't in the corpus (labels store the
  winning path candidate, not the file's tags). Instrument is `mise run
  tag-scan` + unit tests replicating the field cases. Confirmed no eval change
  (fuzzy.ts untouched).
- **Observed**: baseline tag-scan 2026-07-13 (post-restart, veto live): 3162
  Lexicon tracks, 167 flagged — **88 with contradicting artist tags** (69
  MISMATCH-artist + 19 MISMATCH-both), the exact class the veto targets. These
  were placed *before* the veto and remain (it only stops new placements);
  cleanup is separate. The number to watch is that this doesn't grow after new
  download batches. (Full CSV: `~/Backups/crate-sync/lexicon-tag-scan-<date>.csv`.)
- **Status**: active. Complements the `f9f52e8` suspect flag (that catches
  non-corroborating tags; this fails actively-contradicting ones).

## 2026-07-11 — Zero duration treated as unknown (`916e291`)

- **Change**: `durationMs <= 0` is treated as "unknown" (similarity 0.5, like a
  null duration) instead of a real 0-second value, in `durationSimilarity`,
  the bg54 duration-conflict gate, and the post-download validation duration
  checks (`isUnknownDuration` helper).
- **Motivation**: file-imported playlist tracks (M3U/CSV without EXTINF) store
  `duration_ms = 0` because the schema column is NOT NULL. The matcher scored
  that as a real 0s track: duration term 0%, AND the conflict gate saw 0-vs-real
  as a >30s conflict → *suppressed the title+artist boost*. Title-100%/
  artist-100% file-import tracks (e.g. "24 House MT" — MY ADDICTION, More)
  landed ~71% and were parked for review instead of auto-confirming.
- **Expected**: file-import tracks with strong title+artist agreement stop
  being penalized twice; no change where durations are real. Precision-neutral
  (a genuinely wrong version still fails on its real duration).
- **Eval delta** (271-label corpus, before → after): identical — 72 fixed /
  121 fooled false positives, 53 kept / 5 regressed confirmed-good. Expected:
  corpus labels are Soulseek candidates with real audio durations, so the
  change is invisible to eval. Verified directly instead: the two reported
  "24 House MT" tracks lift 71% → 93% (auto-confirm); the third (real artist
  difference) stays at a genuine 80% review.
- **Observed**: —
- **Status**: active.

## 2026-07-09 — Near-miss parking (bg45)

- **Change**: best Lexicon candidate scoring in `[nearMissThreshold, reviewThreshold)`
  (0.5 → 0.7) becomes a parked `pending` match instead of `not_found` —
  review instead of download. Breakdown shown in Review ("what failed").
- **Motivation**: 63 matches in the 0.5-0.65 band; 21 tracks churning in
  failed/wishlisted downloads for versions that existed in Lexicon
  (e.g. "House Music Machine" radio edit vs Extended Mix, score 0.62).
- **Expected**: fewer unnecessary downloads; every decision feeds the corpus.
- **Observed**: —
- **Status**: active.

## 2026-07-09 — Lexicon-inspired upgrades (bg56, `2f94b63`)

- **Change** (three parts, ported from the Lexicon reverse-engineering in
  `docs/lexicon-matching.md`):
  1. `stripVersionDescriptors` — ~60 descriptor phrases removed anywhere in
     the title (DJ-pool tags `quick hit clean`/`ck cut`/`redrum`/`xtendamix`,
     YouTube noise `official video`), trailing remaster/edition suffixes,
     bracket unification; wired into the dj-strip fallback only.
  2. Artist tokenization — split credits on `and/&/feat./vs./,/// X`,
     strip honorifics; a shared exact token floors artist at 0.85 **only
     when the title corroborates** (≥ review threshold) — a shared artist
     must never rescue a different song.
  3. Artist-token fast path for library-wide matching (bucket by token,
     full scan fallback) — recall-identical by construction.
- **Motivation**: Lexicon's own matcher handles version descriptors and
  multi-artist credits better; false negatives on remix/multi-credit titles.
- **Observed**: verified against the bg58 eval corpus at merge time: no
  pinned false positive regressed, no confirmed-good match lost.
- **Status**: active.

## 2026-07-08 — Verification verdicts + suspect downgrades (bg57 pt1, `893c843`)

- **Change**: `verifyDownload` returns a full verdict; passes within 0.1 of
  the threshold, or won by an unknown-artist candidate, are downgraded to
  `suspect` (still placed; flagged for re-verification/review). Per-field
  `breakdown` added to `MatchResult` (title/artist/album/duration sub-scores,
  fallback used, unknown-artist flag, boost flag).
- **Motivation**: bare-boolean validation hid *why* files passed; needed an
  audit trail for the wrong-metadata class.
- **Observed**: the suspect queue works — 2026-07-11 tag-scan confirmed the
  flagged class (unknown-artist wins) is precisely where wrong files hide.
- **Status**: active. (Parts 2-3: library_verify job + AcoustID
  fingerprinting; fingerprinting still disabled in config as of 2026-07-12.)

## 2026-07-08 — Duration-conflict gate on the strong-match boost (bg54, `ff3eae9`)

- **Change**: the 0.9 score floor (title+artist ≥0.9) no longer applies when
  both durations are known and differ >30s (`DURATION_CONFLICT_MS`, aligned
  with moderate validation).
- **Motivation**: "Song (Extended Mix)" ranked ≥0.9 for a radio-edit request
  via remix-stripping; each wrong version cost a download + 30-min timeout
  before post-download validation rejected it.
- **Expected**: wrong versions outranked before download; unknown durations
  keep the boost (no recall change).
- **Observed**: wrong-version churn stopped in the post-restart backlog runs.
- **Status**: active.

## 2026-07-08 — Full-path artist inference; unknown ≠ mismatch (bg49, `79c3fc3`)

- **Change**:
  1. Soulseek candidates built from the FULL remote path (basename split,
     grandparent/parent dirs, "Artist - Album" folder split), best wins.
  2. Empty artist on one side scores 0.5 ("unknown", like missing duration)
     and skips the artist reject gate; both-known mismatches still gate.
  3. Track-number stripping no longer eats numeric artists ("50 Cent", "113").
- **Motivation**: album rips (`Artist/Album/01 Title.flac`) — the dominant
  share format for popular music — parsed to artist "" and were dropped as
  "artist mismatch" before ranking. Primary cause of "popular songs never
  download".
- **Observed**: immediately vindicated — "Plastic Operator — Folder" found
  37 files, winner an album rip scored 0.9995; 533 downloads completed in
  the 24h after activation vs ~0 for weeks. **Trade-off surfaced 2026-07-11**:
  same-title/wrong-artist files with contradicting tags pass via the
  unknown-artist path candidate (~20 field cases) → tag-contradiction veto
  proposed above. Net: large recall win, known precision cost, bounded by
  suspect-flagging.
- **Status**: active.

---

## Pre-overhaul history (for context)

- **2026-05-xx — Single-char artist collapse (bg37, `4c279c5`)**: "A C D C" →
  "acdc" in `normalizeArtist`. Active.
- **2026-04-xx — Strong-match boost (`2b8578f`)**: floor 0.9 when title+artist
  ≥0.9 so album mismatch can't tank same-song-different-album. Active, but
  see bg54 gate (2026-07-08) — unconditional boost caused wrong-version
  downloads for over two months.
- **2026-04-xx — Title gate (`f42715b`)**: reject when titles don't match at
  all (MIN_TITLE_THRESHOLD 0.3) regardless of other fields. Active.
- **2026-04-xx — DJ-suffix normalization + notFoundThreshold (`69b89e8`)**:
  `normalizeTitle` strips parentheticals/key-BPM/feat; second title fallback
  in the matcher. Active.
- **2026-03-xx — slsk-batchdl techniques (`f5acbbb`)**: baseline weighted
  fuzzy matcher — Jaccard+Damerau-Levenshtein max, per-context weights,
  artist containment floor 0.7, remix-strip fallback, duration power decay.
  Active foundation.

## Lessons so far

- Every recall rule needs a named precision counterweight (bg49 ↔ suspect
  flags + proposed tag veto; boost ↔ duration gate). Ship them together.
- Post-download validation is the wrong place to catch rankable evidence —
  a wrong version caught at validation costs a download + timeout cycle
  (bg54's lesson).
- The corpus (`match_labels`) is the only defense against re-breaking old
  cases while chasing new ones — run `mise run matcher:eval` around every
  change, no exceptions.
