/**
 * Named ranking strategies for the backtest (bg88). `baseline` is what
 * production does today; every other entry is a candidate change expressed
 * as options to the same pure `rankSearchFiles`. A candidate that wins on
 * the holdout gets wired into production with the same options.
 */
import type { MatchingConfig, DownloadConfig } from "../../config.js";
import type { Strategy } from "./simulate.js";

export function buildStrategies(
  matching: MatchingConfig,
  download: DownloadConfig,
): Record<string, Strategy> {
  const matcher: Strategy["matcher"] = {
    autoAcceptThreshold: matching.autoAcceptThreshold,
    reviewThreshold: matching.reviewThreshold,
    context: "soulseek",
    weights: matching.soulseekWeights,
    artistRejectThreshold: 0.3,
  };
  const rank: Strategy["rank"] = {
    allowedFormats: new Set(download.formats.map((f) => f.toLowerCase())),
    minBitrate: download.minBitrate,
  };
  const baseline: Strategy = {
    name: "baseline",
    description: "Production ranking as of the current code",
    matcher,
    rank,
  };

  const variants: Strategy[] = [
    baseline,
    {
      ...baseline,
      name: "pre-bg79",
      description: "Baseline without the artist-evidence rule (calibration: reproduces the files that were really downloaded)",
      rank: { ...rank, requireArtistEvidence: false },
    },
    {
      ...baseline,
      name: "duration-gate-10s",
      description: "Drop files whose slskd length is known and more than 10 s off",
      rank: { ...rank, maxDurationDiffMs: 10_000 },
    },
    {
      ...baseline,
      name: "duration-gate-5s",
      description: "Drop files whose slskd length is known and more than 5 s off",
      rank: { ...rank, maxDurationDiffMs: 5_000 },
    },
    {
      ...baseline,
      name: "version-aware",
      description: "Scale the score by requested-vs-offered version agreement (remix/extended/edit/live, 9vp2)",
      matcher: { ...matcher, versionAware: true },
    },
    {
      ...baseline,
      name: "version-aware+duration-gate-10s",
      description: "version-aware plus the 10 s duration gate: does duration already cover it?",
      matcher: { ...matcher, versionAware: true },
      rank: { ...rank, maxDurationDiffMs: 10_000 },
    },
    {
      ...baseline,
      name: "min-score-0.65",
      description: "Never download a file whose best match scores below 0.65 (production tries every match)",
      rank: { ...rank, minScore: 0.65 },
    },
    {
      ...baseline,
      name: "retry-budget-10",
      description: "Baseline, shelving a track after 10 wrong downloads",
      retryBudget: 10,
    },
  ];
  return Object.fromEntries(variants.map((s) => [s.name, s]));
}
