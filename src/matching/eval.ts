/**
 * Matcher eval harness core (bg58 part 2).
 *
 * Replays labeled match decisions (match_labels rows / fixture snapshots)
 * through the current FuzzyMatchStrategy and reports how the matcher behaves
 * against known outcomes:
 *
 * - false_positive labels: the matcher once accepted these and a human (or
 *   validation) rejected them. "Fooled" = the current matcher would still
 *   score them above the acceptance threshold.
 * - confirmed_good labels: real matches. "Regressed" = the current matcher
 *   now scores them below the review threshold (they would vanish from
 *   review instead of being confirmable).
 *
 * Used by scripts/matcher-eval.ts (full DB corpus + run-to-run diff) and the
 * fixture-based vitest invariants.
 */
import type { TrackInfo, MatchBreakdown } from "../types/common.js";
import { FuzzyMatchStrategy } from "./fuzzy.js";
import type { MatchContext } from "./types.js";
import { trackInfoCandidatesFromFilename } from "./filename-candidates.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The subset of a match_labels row the eval needs (DB row or fixture). */
export interface EvalLabel {
  id: string;
  label: "false_positive" | "confirmed_good";
  context?: string | null;
  expected: string;   // JSON TrackInfo
  candidate: string;  // JSON TrackInfo (may carry extra keys: path, tags…)
  score?: number | null;
  threshold?: number | null;
}

export type FalsePositiveCause =
  | "unknown-artist"
  | "remix-strip-collision"
  | "dj-strip-collision"
  | "duration-conflict"
  | "string-collision";

export interface LabelOutcome {
  id: string;
  label: EvalLabel["label"];
  /** Score the CURRENT matcher gives the pair (0 = no result / gated out). */
  score: number;
  /** Threshold the outcome is judged against. */
  threshold: number;
  /** false_positive: still above threshold. confirmed_good: below review. */
  bad: boolean;
  cause?: FalsePositiveCause;
  expected: TrackInfo;
  candidate: TrackInfo;
}

export interface EvalReport {
  falsePositives: {
    total: number;
    /** Current matcher would still accept them (bad). */
    fooled: LabelOutcome[];
    /** Current matcher now scores them below threshold (good). */
    fixed: number;
    byCause: Record<string, number>;
  };
  confirmedGood: {
    total: number;
    /** Still at or above the review threshold (good). */
    kept: number;
    /** Dropped below the review threshold (bad — recall regression). */
    regressed: LabelOutcome[];
  };
  outcomes: LabelOutcome[];
}

export interface EvalOptions {
  autoAcceptThreshold?: number;
  reviewThreshold?: number;
  /** Fallback acceptance threshold for false positives without one stored. */
  defaultFpThreshold?: number;
  /**
   * Artist-similarity gate applied to every context, matching production
   * (soulseek/post-download hardcode 0.3; lexicon gained the same gate in
   * bg63). Without this the eval harness understated how well the matcher
   * actually rejects wrong-artist candidates.
   */
  artistRejectThreshold?: number;
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

function parseTrackInfo(json: string): TrackInfo | null {
  try {
    const raw = JSON.parse(json) as Partial<TrackInfo>;
    return {
      title: raw.title ?? "",
      artist: raw.artist ?? "",
      album: raw.album,
      durationMs: raw.durationMs,
      isrc: raw.isrc,
    };
  } catch {
    return null;
  }
}

/** Remote path of a search-time (ranking) label, if the candidate has one. */
function parseRankingPath(json: string): string | null {
  try {
    const raw = JSON.parse(json) as { path?: unknown };
    return typeof raw.path === "string" && raw.path.length > 0 ? raw.path : null;
  } catch {
    return null;
  }
}

function classifyCause(
  breakdown: MatchBreakdown | undefined,
  expected: TrackInfo,
  candidate: TrackInfo,
): FalsePositiveCause {
  if (breakdown?.artistUnknown) return "unknown-artist";
  if (breakdown?.titleFallback === "remix-stripped") return "remix-strip-collision";
  if (breakdown?.titleFallback === "dj-stripped") return "dj-strip-collision";
  if (
    expected.durationMs != null &&
    candidate.durationMs != null &&
    Math.abs(expected.durationMs - candidate.durationMs) > 30_000
  ) {
    return "duration-conflict";
  }
  return "string-collision";
}

/**
 * Replay every label through the current matcher and report outcomes.
 * Labels whose payloads don't parse, or whose candidate has no identity at
 * all (no title AND no artist — e.g. duration-only backfills), are skipped.
 */
export function evalCorpus(labels: EvalLabel[], options: EvalOptions = {}): EvalReport {
  const autoAccept = options.autoAcceptThreshold ?? 0.9;
  const review = options.reviewThreshold ?? 0.7;
  const defaultFpThreshold = options.defaultFpThreshold ?? 0.5;
  const artistRejectThreshold = options.artistRejectThreshold ?? 0.3;

  const outcomes: LabelOutcome[] = [];

  for (const label of labels) {
    const expected = parseTrackInfo(label.expected);
    const candidate = parseTrackInfo(label.candidate);
    if (!expected || !candidate) continue;
    if (!candidate.title && !candidate.artist) continue;

    const context: MatchContext =
      label.context === "lexicon" || label.context === "soulseek"
        ? label.context
        : "post-download";
    const strategy = new FuzzyMatchStrategy({
      autoAcceptThreshold: autoAccept,
      reviewThreshold: review,
      context,
      artistRejectThreshold,
    });

    // Search-time ranking replay (bg80): a soulseek label carrying a remote
    // path is scored the way DownloadService.rankResults scored it — every
    // path-derived candidate, best wins — and ranking accepts ANY surviving
    // candidate, so the acceptance threshold is 0.
    const rankingPath = context === "soulseek" ? parseRankingPath(label.candidate) : null;
    const scored = rankingPath
      ? trackInfoCandidatesFromFilename(rankingPath).map((c) => ({
          ...c,
          durationMs: candidate.durationMs,
        }))
      : [candidate];

    const results = strategy
      .match(expected, scored)
      .slice()
      .sort((a, b) => b.score - a.score);
    const score = results.length > 0 ? results[0].score : 0;
    const breakdown = results.length > 0 ? results[0].breakdown : undefined;

    if (label.label === "false_positive") {
      const threshold = rankingPath ? 0 : (label.threshold ?? defaultFpThreshold);
      const bad = score > threshold;
      outcomes.push({
        id: label.id,
        label: label.label,
        score,
        threshold,
        bad,
        cause: bad ? classifyCause(breakdown, expected, candidate) : undefined,
        expected,
        candidate,
      });
    } else {
      const bad = score < review;
      outcomes.push({
        id: label.id,
        label: label.label,
        score,
        threshold: review,
        bad,
        expected,
        candidate,
      });
    }
  }

  const fp = outcomes.filter((o) => o.label === "false_positive");
  const good = outcomes.filter((o) => o.label === "confirmed_good");
  const fooled = fp.filter((o) => o.bad);
  const regressed = good.filter((o) => o.bad);

  const byCause: Record<string, number> = {};
  for (const o of fooled) {
    const cause = o.cause ?? "string-collision";
    byCause[cause] = (byCause[cause] ?? 0) + 1;
  }

  return {
    falsePositives: {
      total: fp.length,
      fooled,
      fixed: fp.length - fooled.length,
      byCause,
    },
    confirmedGood: {
      total: good.length,
      kept: good.length - regressed.length,
      regressed,
    },
    outcomes,
  };
}
