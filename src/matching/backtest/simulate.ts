/**
 * Backtest simulator (bg88): replay a ranking strategy over frozen episodes
 * and count what it would have downloaded. Calls the same `rankSearchFiles`
 * production uses — a strategy is only a set of options for it.
 */
import type { TrackInfo } from "../../types/common.js";
import type { FuzzyMatchConfig } from "../types.js";
import { FuzzyMatchStrategy } from "../fuzzy.js";
import { rankSearchFiles, buildFileKey, type RankOptions } from "../ranking.js";
import { generateSearchQueries } from "../../search/query-builder.js";
import type { Episode, TruthVerdict } from "./corpus.js";

export interface Strategy {
  name: string;
  description: string;
  matcher: FuzzyMatchConfig;
  rank: Omit<RankOptions, "matcher" | "rejectedKeys">;
  /** Stop after this many wrong downloads for a track. Unlimited when unset. */
  retryBudget?: number;
}

export interface WalkStep {
  fileKey: string;
  score: number;
  label: string;
  verdict: TruthVerdict | "unknown";
}

export interface EpisodeResult {
  trackId: string;
  source: string;
  /** Files in download order: each strategy label's ranking, deduplicated. */
  walk: WalkStep[];
  /** Judged files in the episode's corpus, whatever the strategy ranks. */
  goodInCorpus: number;
  badInCorpus: number;
  goodEligible: number;
  badEligible: number;
  /** Wrong downloads before the first good file (or all, if none), budget applied. */
  wrongDownloads: number;
  /** Unjudged files met before the walk ended. */
  unknownBeforeEnd: number;
  outcome: "resolved" | "shelved" | "exhausted" | "unknown" | "empty";
}

/**
 * Walk order mirrors production: query strategies in order, each ranked
 * list tried to exhaustion (rejection memory pushes a re-search on to the
 * next strategy), a file never tried twice.
 */
export function simulateEpisode(strategy: Strategy, episode: Episode): EpisodeResult {
  const matcher = new FuzzyMatchStrategy(strategy.matcher);
  const track: TrackInfo = {
    title: episode.track.title,
    artist: episode.track.artist,
    durationMs: episode.track.durationMs,
  };

  const walk: WalkStep[] = [];
  const seen = new Set<string>();
  for (const { label } of generateSearchQueries(track)) {
    const search = episode.byLabel.get(label);
    if (!search) continue;
    const { ranked } = rankSearchFiles(search.files, track, { ...strategy.rank, matcher });
    for (const r of ranked) {
      const fileKey = buildFileKey(r.file.username, r.file.filename);
      if (seen.has(fileKey)) continue;
      seen.add(fileKey);
      walk.push({
        fileKey,
        score: r.score,
        label,
        verdict: episode.truth.get(fileKey)?.verdict ?? "unknown",
      });
    }
  }

  let goodInCorpus = 0;
  let badInCorpus = 0;
  for (const row of episode.truth.values()) {
    if (row.verdict === "good") goodInCorpus++;
    else badInCorpus++;
  }

  let wrongDownloads = 0;
  let unknownBeforeEnd = 0;
  let outcome: EpisodeResult["outcome"] = walk.length === 0 ? "empty" : "exhausted";
  for (const step of walk) {
    if (step.verdict === "good") {
      outcome = "resolved";
      break;
    }
    if (step.verdict === "bad") {
      wrongDownloads++;
      if (strategy.retryBudget != null && wrongDownloads >= strategy.retryBudget) {
        outcome = "shelved";
        break;
      }
    } else {
      unknownBeforeEnd++;
    }
  }
  // Nothing judged on the way: the corpus cannot say how this would end.
  if (outcome === "exhausted" && wrongDownloads === 0) outcome = "unknown";

  return {
    trackId: episode.track.id,
    source: episode.source,
    walk,
    goodInCorpus,
    badInCorpus,
    goodEligible: walk.filter((s) => s.verdict === "good").length,
    badEligible: walk.filter((s) => s.verdict === "bad").length,
    wrongDownloads,
    unknownBeforeEnd,
    outcome,
  };
}

export interface StrategyReport {
  strategy: string;
  episodes: number;
  /** Judged files the strategy would still consider, out of those in the corpus. */
  goodEligible: number;
  goodInCorpus: number;
  badEligible: number;
  badInCorpus: number;
  /** Verdict of the first pick. */
  firstPick: Record<TruthVerdict | "unknown" | "none", number>;
  wrongDownloads: number;
  /** Episodes that have a known-good file in the corpus. */
  solvable: number;
  /** …and where the strategy reaches one. */
  solved: number;
  outcomes: Record<EpisodeResult["outcome"], number>;
  /** Share of walked steps (up to the end of each walk) that were unjudged. */
  unknownSteps: number;
  judgedSteps: number;
}

export function summarize(strategy: string, results: EpisodeResult[]): StrategyReport {
  const report: StrategyReport = {
    strategy,
    episodes: results.length,
    goodEligible: 0,
    goodInCorpus: 0,
    badEligible: 0,
    badInCorpus: 0,
    firstPick: { good: 0, bad: 0, unknown: 0, none: 0 },
    wrongDownloads: 0,
    solvable: 0,
    solved: 0,
    outcomes: { resolved: 0, shelved: 0, exhausted: 0, unknown: 0, empty: 0 },
    unknownSteps: 0,
    judgedSteps: 0,
  };
  for (const r of results) {
    report.goodEligible += r.goodEligible;
    report.goodInCorpus += r.goodInCorpus;
    report.badEligible += r.badEligible;
    report.badInCorpus += r.badInCorpus;
    report.firstPick[r.walk[0]?.verdict ?? "none"]++;
    report.wrongDownloads += r.wrongDownloads;
    if (r.goodInCorpus > 0) {
      report.solvable++;
      if (r.outcome === "resolved") report.solved++;
    }
    report.outcomes[r.outcome]++;
    report.unknownSteps += r.unknownBeforeEnd;
    report.judgedSteps += r.wrongDownloads + (r.outcome === "resolved" ? 1 : 0);
  }
  return report;
}

export interface Flip {
  trackId: string;
  source: string;
  fileKey: string;
  verdict: TruthVerdict;
  /** "dropped" = baseline ranked it, the strategy does not. */
  change: "dropped" | "added";
}

/** Judged files whose eligibility differs between two runs over the same episodes. */
export function diffRuns(baseline: EpisodeResult[], candidate: EpisodeResult[]): Flip[] {
  const flips: Flip[] = [];
  const candidateById = new Map(candidate.map((r) => [`${r.trackId}\u0000${r.source}`, r]));
  for (const base of baseline) {
    const cand = candidateById.get(`${base.trackId}\u0000${base.source}`);
    if (!cand) continue;
    const judged = (r: EpisodeResult) =>
      new Map(r.walk.filter((s) => s.verdict !== "unknown").map((s) => [s.fileKey, s.verdict as TruthVerdict]));
    const a = judged(base);
    const b = judged(cand);
    for (const [fileKey, verdict] of a) {
      if (!b.has(fileKey)) flips.push({ trackId: base.trackId, source: base.source, fileKey, verdict, change: "dropped" });
    }
    for (const [fileKey, verdict] of b) {
      if (!a.has(fileKey)) flips.push({ trackId: base.trackId, source: base.source, fileKey, verdict, change: "added" });
    }
  }
  return flips;
}

/** Deterministic 70/30 split by track id, so tuning never sees the holdout. */
export function splitOf(trackId: string): "tune" | "holdout" {
  let h = 2166136261;
  for (let i = 0; i < trackId.length; i++) {
    h ^= trackId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 10 < 7 ? "tune" : "holdout";
}

// ---------------------------------------------------------------------------
// Retry-budget policy replay (needs only rejection history)
// ---------------------------------------------------------------------------

export interface TrackHistory {
  trackId: string;
  /** Creation times (ms) of the track's validation rejections. */
  rejectionTimes: number[];
  /** When the track was finally placed from Soulseek, if it was. */
  placedAt: number | null;
}

export interface RetryBudgetReport {
  budget: number;
  /** Wrong downloads that would not have happened. */
  downloadsAvoided: number;
  /** Tracks that stop being retried. */
  tracksShelved: number;
  /** Of those, tracks that in reality were placed after more rejections than the budget. */
  placementsLost: number;
}

export function replayRetryBudget(history: TrackHistory[], budgets: number[]): RetryBudgetReport[] {
  return budgets.map((budget) => {
    const report: RetryBudgetReport = { budget, downloadsAvoided: 0, tracksShelved: 0, placementsLost: 0 };
    for (const track of history) {
      if (track.rejectionTimes.length < budget) continue;
      report.tracksShelved++;
      report.downloadsAvoided += track.rejectionTimes.length - budget;
      if (track.placedAt != null) {
        const before = track.rejectionTimes.filter((t) => t < track.placedAt!).length;
        if (before >= budget) report.placementsLost++;
      }
    }
    return report;
  });
}
