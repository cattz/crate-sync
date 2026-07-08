/**
 * Artist-token candidate pre-filter (bg56, Lexicon-style).
 *
 * Library-wide matching scores every source track against every candidate —
 * O(sources × candidates). Bucketing candidates by their individual
 * normalized artist tokens lets the common case (the artist exists in the
 * library under a matching name) run against a small bucket instead.
 *
 * The filter is exact-token, so it can miss fuzzy artist matches
 * ("Blond-Ish" vs "Blondish"). Callers MUST treat it as a fast path only:
 * if the pre-filtered subset doesn't produce a high-confidence match, fall
 * back to the full scan. Recall is then identical to a full scan by
 * construction.
 */
import type { TrackInfo } from "../types/common.js";
import { artistTokens } from "./normalize.js";

export interface ArtistTokenIndex {
  buckets: Map<string, number[]>;
}

/** Build a token → candidate-indexes map. O(candidates). */
export function buildArtistTokenIndex(candidates: TrackInfo[]): ArtistTokenIndex {
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < candidates.length; i++) {
    for (const token of artistTokens(candidates[i].artist)) {
      const bucket = buckets.get(token);
      if (bucket) bucket.push(i);
      else buckets.set(token, [i]);
    }
  }
  return { buckets };
}

/**
 * Candidates sharing at least one artist token with the source, in original
 * order. Empty when the source has no artist tokens (caller should full-scan).
 */
export function prefilterByArtistTokens(
  source: TrackInfo,
  candidates: TrackInfo[],
  index: ArtistTokenIndex,
): TrackInfo[] {
  const tokens = artistTokens(source.artist);
  if (tokens.length === 0) return [];

  const indexes = new Set<number>();
  for (const token of tokens) {
    for (const i of index.buckets.get(token) ?? []) indexes.add(i);
  }
  return Array.from(indexes).sort((a, b) => a - b).map((i) => candidates[i]);
}
