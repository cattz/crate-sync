import type { TrackInfo, MatchResult, TitleFallback, MatchBreakdown } from "../types/common.js";
import {
  placeholderInterpretations,
  isSoundalike,
  swappedInterpretation,
  SWAP_MIN_SUBSCORE,
  artistInTitleInterpretations,
  ARTIST_IN_TITLE_MIN_ARTIST,
  untruncatedTitle,
} from "./tag-candidates.js";

type Interpretation = NonNullable<MatchBreakdown["interpretation"]>;

const LIVE_ORDER_PENALTY = 0.03;
const LIVE_RE = /\blive\b|\bunplugged\b|\bin concert\b|\bcity limits\b|\bpeel session\b/i;
import type {
  MatchStrategy,
  FuzzyMatchConfig,
  WeightProfile,
  MatchContext,
} from "./types.js";
import {
  normalizeBase,
  normalizeArtist,
  normalizeTitle,
  removeStopwords,
  stripRemixSuffix,
  stripVersionDescriptors,
  artistTokens,
} from "./normalize.js";
import { parseVersion, versionFactor } from "./version.js";

const MIN_THRESHOLD = 0.3;
const MIN_TITLE_THRESHOLD = 0.3;
/**
 * Duration difference beyond which two known durations are treated as
 * different versions of a track. Matches the post-download validation
 * threshold in moderate mode (30s).
 */
const DURATION_CONFLICT_MS = 30_000;

const WEIGHT_PRESETS: Record<MatchContext, WeightProfile> = {
  lexicon: { title: 0.3, artist: 0.3, album: 0.15, duration: 0.25 },
  soulseek: { title: 0.3, artist: 0.25, album: 0.1, duration: 0.35 },
  "post-download": { title: 0.3, artist: 0.3, album: 0.15, duration: 0.25 },
};

const DEFAULT_WEIGHTS: WeightProfile = WEIGHT_PRESETS.lexicon;

/** Split a normalized string into a set of unique words. */
function wordSet(s: string): Set<string> {
  if (s.length === 0) return new Set();
  return new Set(s.split(" "));
}

/** Jaccard similarity between two word sets: |intersection| / |union|. */
function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;

  let intersection = 0;
  for (const word of a) {
    if (b.has(word)) intersection++;
  }

  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Damerau-Levenshtein distance: handles insertions, deletions,
 * substitutions, and transpositions of adjacent characters.
 */
function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  // Use matrix for full Damerau-Levenshtein (not optimal-string-alignment)
  const d: number[][] = Array.from({ length: m + 2 }, () =>
    new Array<number>(n + 2).fill(0),
  );

  const maxDist = m + n;
  d[0][0] = maxDist;

  for (let i = 0; i <= m; i++) {
    d[i + 1][0] = maxDist;
    d[i + 1][1] = i;
  }
  for (let j = 0; j <= n; j++) {
    d[0][j + 1] = maxDist;
    d[1][j + 1] = j;
  }

  const da: Record<string, number> = {};

  for (let i = 1; i <= m; i++) {
    let db = 0;
    for (let j = 1; j <= n; j++) {
      const i1 = da[b[j - 1]] || 0;
      const j1 = db;
      let cost = 1;
      if (a[i - 1] === b[j - 1]) {
        cost = 0;
        db = j;
      }
      d[i + 1][j + 1] = Math.min(
        d[i][j] + cost, // substitution
        d[i + 1][j] + 1, // insertion
        d[i][j + 1] + 1, // deletion
        d[i1][j1] + (i - i1 - 1) + 1 + (j - j1 - 1), // transposition
      );
    }
    da[a[i - 1]] = i;
  }

  return d[m + 1][n + 1];
}

/** Edit distance similarity: 1 - dist / max(len1, len2). */
export function editSimilarity(a: string, b: string): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const dist = damerauLevenshtein(a, b);
  return 1 - dist / Math.max(a.length, b.length);
}

/**
 * String similarity: max of Jaccard (with stopword removal) and edit distance.
 * Takes pre-normalized strings.
 */
function stringSimilarity(normA: string, normB: string): number {
  const wordsA = removeStopwords(wordSet(normA));
  const wordsB = removeStopwords(wordSet(normB));
  const jaccard = jaccardSimilarity(wordsA, wordsB);
  const edit = editSimilarity(normA, normB);
  return Math.max(jaccard, edit);
}

/** Floor applied when two multi-artist credits share an exact artist token. */
const SHARED_ARTIST_FLOOR = 0.85;

/**
 * Artist similarity with containment floor:
 * if one normalized artist contains the other, floor at 0.7.
 * Handles "Artist feat. Other" vs "Artist" cases.
 *
 * The bg56 shared-artist-token floor (0.85) is applied separately in match(),
 * gated on title agreement — a shared artist must never rescue a pair whose
 * titles disagree (same artist, different song).
 */
function artistSimilarity(normA: string, normB: string): number {
  const base = stringSimilarity(normA, normB);
  if (normA.length > 0 && normB.length > 0) {
    if (normA.includes(normB) || normB.includes(normA)) {
      return Math.max(base, 0.7);
    }
  }
  return base;
}

/** Any exact artist token shared between two credits (bg56). */
function hasSharedArtistToken(tokensA: string[], tokensB: string[]): boolean {
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  const setB = new Set(tokensB);
  return tokensA.some((t) => setB.has(t));
}

/**
 * A duration is "unknown" when it's null/undefined OR zero: file-imported
 * tracks (M3U/CSV without EXTINF) store 0 because the schema column is NOT
 * NULL, and a literal 0-second duration is never a real track. Treating 0 as
 * unknown avoids penalizing these as a hard duration mismatch.
 */
function isUnknownDuration(ms: number | null | undefined): boolean {
  return ms == null || ms <= 0;
}

/** Duration similarity: smooth power decay. max(0, 1 - (diff/30000)^1.5) */
function durationSimilarity(
  aMs: number | undefined,
  bMs: number | undefined,
): number {
  const aUnknown = isUnknownDuration(aMs);
  const bUnknown = isUnknownDuration(bMs);
  if (aUnknown && bUnknown) return 1.0; // both missing → no penalty
  if (aUnknown || bUnknown) return 0.5; // one missing → uncertain
  const diff = Math.abs(aMs! - bMs!);
  return Math.max(0, 1 - Math.pow(diff / 30000, 1.5));
}

function assignConfidence(
  score: number,
  config: FuzzyMatchConfig,
): "high" | "review" | "low" {
  if (score >= config.autoAcceptThreshold) return "high";
  if (score >= config.reviewThreshold) return "review";
  return "low";
}

export class FuzzyMatchStrategy implements MatchStrategy {
  readonly name = "fuzzy";
  private readonly config: FuzzyMatchConfig;
  private readonly weights: WeightProfile;

  constructor(config: FuzzyMatchConfig) {
    this.config = config;
    this.weights =
      config.weights ??
      (config.context ? WEIGHT_PRESETS[config.context] : DEFAULT_WEIGHTS);
  }

  match(source: TrackInfo, candidates: TrackInfo[]): MatchResult[] {
    // Re-readings of a messy candidate tag, scored next to the tag as-is; the
    // best wins and is reported against the ORIGINAL candidate:
    // - bg82 "parsed-title": placeholder/empty artist, "Artist - Title" in title
    // - bg83 "swapped": artist and title fields inverted; only counts when both
    //   sub-scores clear SWAP_MIN_SUBSCORE
    // - bg89 "artist-in-title" / "truncated": real artist field but performer in
    //   the title, or ID3v1-cut title; only counts with a strong artist score
    const plain: TrackInfo[] = [];
    const results: MatchResult[] = [];
    const reread: [TrackInfo, Map<TrackInfo, Interpretation>][] = [];
    for (const c of candidates) {
      const alts = new Map<TrackInfo, Interpretation>();
      for (const a of placeholderInterpretations(c)) alts.set(a, "parsed-title");
      // bg89 readings are for library tags (Lexicon) only: post-download
      // validation has durations to decide, Soulseek paths are parsed upstream,
      // and there they re-admitted a known false positive (mixed-compilation cut).
      const libraryTags = this.config.context === "lexicon";
      if (libraryTags) for (const a of artistInTitleInterpretations(c)) alts.set(a, "artist-in-title");
      const sw = swappedInterpretation(source, c);
      if (sw) alts.set(sw, "swapped");
      // bg89: ID3v1-truncated title, on the tag as-is or on any reading of it
      if (libraryTags) {
        for (const [a, kind] of [[c, undefined], ...alts] as [TrackInfo, Interpretation | undefined][]) {
          const full = untruncatedTitle(c.title, a.title, source.title);
          if (full) alts.set({ ...a, title: full }, kind === "swapped" ? "swapped" : "truncated");
        }
      }
      if (alts.size) reread.push([c, alts]);
      else plain.push(c);
    }
    results.push(...this.matchPlain(source, plain));
    for (const [c, alts] of reread) {
      const best = this.matchPlain(source, [c, ...alts.keys()]).find((r) => {
        const kind = alts.get(r.candidate);
        const b = r.breakdown;
        if (kind === "swapped") return b != null && b.title >= SWAP_MIN_SUBSCORE && b.artist >= SWAP_MIN_SUBSCORE;
        if (kind === "artist-in-title" || kind === "truncated")
          return b != null && b.artist >= ARTIST_IN_TITLE_MIN_ARTIST;
        return true;
      });
      if (!best) continue;
      const kind = alts.get(best.candidate);
      results.push(
        kind == null
          ? best
          : { ...best, candidate: c, breakdown: best.breakdown && { ...best.breakdown, interpretation: kind } },
      );
    }
    // bg89 near-tie: prefer the studio cut unless the source asks for a live
    // one. Ordering only (scores and thresholds untouched): a live candidate
    // sorts as if LIVE_ORDER_PENALTY lower, so "It's The Nighttime" (ACL live,
    // exact title, 1.00) no longer beats "It's the Night Time" (studio, 0.98).
    const srcLive = LIVE_RE.test(`${source.title} ${source.album ?? ""}`);
    const orderKey = (r: MatchResult) =>
      r.score - (!srcLive && LIVE_RE.test(`${r.candidate.title} ${r.candidate.album ?? ""}`) ? LIVE_ORDER_PENALTY : 0);
    results.sort((a, b) => orderKey(b) - orderKey(a));
    return results;
  }

  private matchPlain(source: TrackInfo, candidates: TrackInfo[]): MatchResult[] {
    const results: MatchResult[] = [];
    const srcSoundalike = isSoundalike(source);

    const srcTitle = normalizeBase(source.title);
    const srcArtist = normalizeArtist(source.artist);
    const srcArtistTokens = artistTokens(source.artist);
    const srcAlbum = source.album ? normalizeBase(source.album) : undefined;
    const srcVersion = this.config.versionAware ? parseVersion(source.title) : undefined;

    for (const candidate of candidates) {
      // bg85: never offer a karaoke/tribute version for a real recording. The
      // reverse is allowed: a karaoke track in a Spotify playlist may resolve
      // to the original (a confirmed-good label in the corpus).
      if (!srcSoundalike && isSoundalike(candidate)) continue;

      const candTitle = normalizeBase(candidate.title);
      const candArtist = normalizeArtist(candidate.artist);
      const candAlbum = candidate.album
        ? normalizeBase(candidate.album)
        : undefined;

      // Artist score. An empty artist on one side means "unknown" (e.g. a
      // Soulseek file named "01 Title.flac" with no artist in the filename)
      // — score it as uncertain like a missing duration, don't treat it as
      // a mismatch. Both empty = no information, no penalty.
      const bothArtistsEmpty = srcArtist.length === 0 && candArtist.length === 0;
      const artistUnknown =
        !bothArtistsEmpty && (srcArtist.length === 0 || candArtist.length === 0);
      let artScore = bothArtistsEmpty
        ? 1
        : artistUnknown
          ? 0.5
          : artistSimilarity(srcArtist, candArtist);

      // Artist gate: early rejection for soulseek context. Only applies when
      // both artists are actually known — an unknown artist is not a mismatch.
      if (
        !artistUnknown &&
        !bothArtistsEmpty &&
        this.config.artistRejectThreshold != null &&
        artScore < this.config.artistRejectThreshold
      ) {
        continue;
      }

      // Title score with remix fallback, then DJ suffix fallback
      let titleScore = stringSimilarity(srcTitle, candTitle);
      let titleFallback: TitleFallback = "plain";
      if (titleScore < this.config.reviewThreshold) {
        // Try stripping remix suffixes
        const strippedSrc = normalizeBase(stripRemixSuffix(source.title));
        const strippedCand = normalizeBase(stripRemixSuffix(candidate.title));
        if (strippedSrc !== srcTitle || strippedCand !== candTitle) {
          const stripped = stringSimilarity(strippedSrc, strippedCand);
          if (stripped > titleScore) {
            titleScore = stripped;
            titleFallback = "remix-stripped";
          }
        }
      }
      if (titleScore < this.config.reviewThreshold) {
        // Try stripping all DJ suffixes: version-descriptor phrases anywhere
        // in the title (bg56 blacklist, incl. bracket unification so
        // "[Radio Edit]" behaves like "(Radio Edit)"), then parentheticals,
        // key/BPM, and feat. credits.
        const djSrc = normalizeBase(normalizeTitle(stripVersionDescriptors(source.title)));
        const djCand = normalizeBase(normalizeTitle(stripVersionDescriptors(candidate.title)));
        if (djSrc !== srcTitle || djCand !== candTitle) {
          const dj = stringSimilarity(djSrc, djCand);
          if (dj > titleScore) {
            titleScore = dj;
            titleFallback = "dj-stripped";
          }
        }
      }

      const durScore = durationSimilarity(
        source.durationMs,
        candidate.durationMs,
      );

      // Album score with weight redistribution when missing
      let { title: wT, artist: wA, album: wAl, duration: wD } = this.weights;

      // Title gate: if titles don't match at all, skip regardless of other fields
      if (titleScore < MIN_TITLE_THRESHOLD) continue;

      // Shared-artist-token floor (bg56): reordered collabs ("A, B" vs
      // "B & A") and primary-artist-only credits vs Spotify's full list
      // should score as the same artist — but only when the title
      // corroborates. A shared artist with a disagreeing title is a
      // different song by that artist, not a match.
      if (
        !bothArtistsEmpty &&
        !artistUnknown &&
        artScore < SHARED_ARTIST_FLOOR &&
        titleScore >= this.config.reviewThreshold &&
        hasSharedArtistToken(srcArtistTokens, artistTokens(candidate.artist))
      ) {
        artScore = SHARED_ARTIST_FLOOR;
      }

      let albumScore = 0;
      if (srcAlbum != null && candAlbum != null) {
        albumScore = stringSimilarity(srcAlbum, candAlbum);
      } else {
        // Redistribute album weight proportionally to title + artist + duration
        const sumOther = wT + wA + wD;
        if (sumOther > 0) {
          wT += wAl * (wT / sumOther);
          wA += wAl * (wA / sumOther);
          wD += wAl * (wD / sumOther);
        }
        wAl = 0;
      }

      let score =
        wT * titleScore + wA * artScore + wAl * albumScore + wD * durScore;

      // When title + artist both match strongly, don't let album mismatch tank
      // the score (same song on different albums/compilations is a valid
      // match). But NOT when both durations are known and conflict beyond the
      // validation threshold — that's a different version (extended mix vs
      // radio edit): boosting it past download thresholds only wastes a full
      // download + timeout cycle before post-download validation rejects it.
      const knownDurationConflict =
        !isUnknownDuration(source.durationMs) &&
        !isUnknownDuration(candidate.durationMs) &&
        Math.abs(source.durationMs! - candidate.durationMs!) > DURATION_CONFLICT_MS;
      let boosted = false;
      if (titleScore >= 0.9 && artScore >= 0.9 && score < 0.9 && !knownDurationConflict) {
        const boostedScore = Math.max(score, 0.9 + (durScore * 0.05));
        boosted = boostedScore > score;
        score = boostedScore;
      }

      // 9vp2: after the boost, so "Jazzmin (Extended Mix)" no longer ties
      // "Jazzmin" at the top when the playlist asks for the plain cut.
      let versionScore: number | undefined;
      if (srcVersion) {
        versionScore = versionFactor(srcVersion, parseVersion(candidate.title));
        score *= versionScore;
      }

      if (score >= MIN_THRESHOLD) {
        results.push({
          candidate,
          score,
          confidence: assignConfidence(score, this.config),
          method: this.name,
          breakdown: {
            title: titleScore,
            artist: artScore,
            album: srcAlbum != null && candAlbum != null ? albumScore : null,
            duration: durScore,
            weights: { title: wT, artist: wA, album: wAl, duration: wD },
            titleFallback,
            artistUnknown,
            boosted,
            ...(versionScore != null && { version: versionScore }),
          },
        });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results;
  }
}
