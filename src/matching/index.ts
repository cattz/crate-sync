export type {
  MatchStrategy,
  MatchOptions,
  MatchContext,
  WeightProfile,
  FuzzyMatchConfig,
} from "./types.js";
export { IsrcMatchStrategy } from "./isrc.js";
export { FuzzyMatchStrategy } from "./fuzzy.js";
export { CompositeMatchStrategy } from "./composite.js";

import type { MatchStrategy, MatchOptions, MatchContext, WeightProfile } from "./types.js";
import type { MatchBreakdown } from "../types/common.js";
import { IsrcMatchStrategy } from "./isrc.js";
import { FuzzyMatchStrategy } from "./fuzzy.js";
import { CompositeMatchStrategy } from "./composite.js";

export interface ReviewParkingConfig {
  nearMissThreshold?: number;
  notFoundThreshold?: number;
  nearMissTitleFloor?: number;
}

/**
 * Whether a scored Lexicon candidate may park for human review instead of
 * falling to not_found.
 *
 * Scores at/above notFoundThreshold are genuine proposals — always park.
 * Below that, in the near-miss band [nearMissThreshold, notFoundThreshold),
 * the TITLE sub-score must also clear nearMissTitleFloor: a near-miss means
 * "probably the same song, something else is off", and title similarity is
 * the only evidence of that. Without the floor, a coincidentally-similar
 * duration plus the 0.5 unknown-artist neutral (blank-artist Lexicon tracks
 * bypass the bg63 artist gate by design) floats completely different songs
 * into the band — 2,363 such rows by 2026-08-05, 93% with title < 0.55.
 * A missing breakdown (non-fuzzy path) leaves the score-only behavior.
 */
export function qualifiesForReviewParking(
  score: number,
  breakdown: MatchBreakdown | undefined,
  cfg: ReviewParkingConfig,
): boolean {
  const notFound = cfg.notFoundThreshold ?? 0.65;
  const nearMiss = Math.min(cfg.nearMissThreshold ?? 0.5, notFound);
  if (score < nearMiss) return false;
  if (score >= notFound) return true;
  const floor = cfg.nearMissTitleFloor ?? 0.6;
  return !breakdown || breakdown.title >= floor;
}

export function createMatcher(
  options: MatchOptions,
  context?: MatchContext,
  weights?: WeightProfile,
  artistRejectThreshold?: number,
): MatchStrategy {
  return new CompositeMatchStrategy(
    [
      new IsrcMatchStrategy(),
      new FuzzyMatchStrategy({ ...options, context, weights, artistRejectThreshold }),
    ],
    options,
  );
}
