export interface TrackInfo {
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  isrc?: string;
  uri?: string;
}

/** Which title-normalization fallback produced the winning title score. */
export type TitleFallback = "plain" | "remix-stripped" | "dj-stripped";

/**
 * Per-field sub-scores behind a composite match score. Weights are the
 * effective weights after album-weight redistribution; `boosted` marks the
 * title+artist agreement boost.
 */
export interface MatchBreakdown {
  title: number;
  artist: number;
  album: number | null;
  duration: number;
  weights: { title: number; artist: number; album: number; duration: number };
  titleFallback: TitleFallback;
  artistUnknown: boolean;
  boosted: boolean;
  /** Set when the score came from a re-reading of the candidate tag (bg82, bg83, bg89). */
  interpretation?: "parsed-title" | "swapped" | "artist-in-title" | "truncated";
  /** Version-agreement factor applied to the score (9vp2, `versionAware`); absent when off. */
  version?: number;
}

export interface MatchResult {
  candidate: TrackInfo;
  score: number;
  confidence: "high" | "review" | "low";
  method: string;
  breakdown?: MatchBreakdown;
}

export type SyncPhase = "match" | "review" | "download";

export type DownloadStatus =
  | "pending"
  | "searching"
  | "downloading"
  | "validating"
  | "moving"
  | "done"
  | "failed";

export type MatchStatus = "pending" | "confirmed" | "rejected";

export type ReviewStatus = "pending" | "confirmed" | "rejected";

export type ValidationStrictness = "strict" | "moderate" | "lenient";
