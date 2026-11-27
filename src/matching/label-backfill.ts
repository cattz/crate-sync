/**
 * Best-effort parser turning historical rejection reasons into approximate
 * match labels (bg58). A validation rejection means the search-time ranking
 * picked a candidate that post-download validation refused — i.e. a ranking
 * false positive that cost a download cycle.
 *
 * Only permanent rejections are worth parsing (transient timeout/network
 * cooldowns say nothing about match quality).
 */

import { trackInfoFromFilename } from "./filename-candidates.js";

export interface ParsedScoreRejection {
  kind: "score";
  score: number;
  threshold: number;
  strictness: "strict" | "moderate";
  /** Artist/title read from the file's audio tags, when present in the reason. */
  tags?: { artist: string; title: string };
  /** Artist/title derived from the filename, when present in the reason. */
  file?: { artist: string; title: string };
}

export interface ParsedDurationRejection {
  kind: "duration";
  expectedS: number;
  gotS: number;
}

/**
 * Tag-contradiction veto: the file was picked on its filename/path, but its
 * embedded tags confidently name a different artist (wrong recording).
 */
export interface ParsedTagContradiction {
  kind: "tag-contradiction";
  tags: { artist: string; title: string };
}

export type ParsedRejection =
  | ParsedScoreRejection
  | ParsedDurationRejection
  | ParsedTagContradiction;

const SCORE_RE =
  /^Score (\d+(?:\.\d+)?) below threshold (\d+(?:\.\d+)?) \((strict|moderate)\)/;
const TAGS_RE = /tags: "(.*?) - (.*?)"(?:,|$)/;
const FILE_RE = /file: "(.*?) - (.*?)"$/;
const TAG_CONTRADICTION_RE = /^Tag contradiction: .*?\(tags: "(.*?) - (.*?)"\)/;
const DURATION_RE =
  /^Duration mismatch: (\d+(?:\.\d+)?)s difference \(expected (\d+)s, got (\d+)s\)/;

/**
 * Parse a rejection reason string. Returns null for anything that isn't a
 * recognizable validation failure — unparseable rows are skipped, never
 * invented.
 */
export function parseRejectionReason(reason: string | null | undefined): ParsedRejection | null {
  if (!reason) return null;

  const score = reason.match(SCORE_RE);
  if (score) {
    const parsed: ParsedScoreRejection = {
      kind: "score",
      score: Number(score[1]),
      threshold: Number(score[2]),
      strictness: score[3] as "strict" | "moderate",
    };
    const tags = reason.match(TAGS_RE);
    if (tags && (tags[1] || tags[2])) {
      parsed.tags = { artist: tags[1], title: tags[2] };
    }
    const file = reason.match(FILE_RE);
    if (file && (file[1] || file[2])) {
      parsed.file = { artist: file[1], title: file[2] };
    }
    return parsed;
  }

  const contradiction = reason.match(TAG_CONTRADICTION_RE);
  if (contradiction && contradiction[1] && contradiction[2]) {
    return {
      kind: "tag-contradiction",
      tags: { artist: contradiction[1], title: contradiction[2] },
    };
  }

  const duration = reason.match(DURATION_RE);
  if (duration) {
    return {
      kind: "duration",
      expectedS: Number(duration[2]),
      gotS: Number(duration[3]),
    };
  }

  return null;
}

/**
 * Build the candidate-side JSON for a backfilled label. `fileKey` is
 * "username:remote\\path" for soulseek rejections — the path is kept as
 * extra evidence alongside whatever artist/title the reason preserved.
 */
export function candidateFromParsed(
  parsed: ParsedRejection,
  fileKey: string,
): Record<string, unknown> | null {
  const path = fileKey.includes(":") ? fileKey.slice(fileKey.indexOf(":") + 1) : fileKey;

  // Tag contradictions only make sense in the search-time view (the tags are
  // what rejected them) — see rankingCandidateFromParsed.
  if (parsed.kind === "tag-contradiction") return null;

  if (parsed.kind === "score") {
    const best = parsed.tags ?? parsed.file;
    if (!best) return null;
    return {
      title: best.title,
      artist: best.artist,
      path,
      tagArtistTitle: parsed.tags ? `${parsed.tags.artist} - ${parsed.tags.title}` : undefined,
      fileArtistTitle: parsed.file ? `${parsed.file.artist} - ${parsed.file.title}` : undefined,
    };
  }

  // Duration rejections: title/artist passed validation (the string match was
  // fine) — the candidate was the wrong VERSION. Keep the duration evidence.
  return {
    title: "",
    artist: "",
    path,
    durationMs: parsed.gotS * 1000,
    expectedDurationMs: parsed.expectedS * 1000,
  };
}

/**
 * Score rejections this close to the validation threshold may be genuine
 * matches that validation narrowly refused (remasters, long suffixes) — not
 * trustworthy as "ranking picked the wrong file" evidence.
 */
export const RANKING_LABEL_SCORE_MARGIN = 0.15;

/**
 * Build the SEARCH-TIME view of a rejected candidate (bg80): the remote path
 * the ranking actually scored, before any tags existed. The eval replays
 * `path` through the same filename parser as `DownloadService.rankResults`,
 * so "fooled" means "ranking would still pick this file".
 *
 * `title`/`artist` carry the best known identity (tags, else the filename
 * parse) for display only. Returns null when the rejection isn't reliable
 * evidence of a ranking mistake (near-threshold score rejections).
 */
export function rankingCandidateFromParsed(
  parsed: ParsedRejection,
  fileKey: string,
): Record<string, unknown> | null {
  const path = fileKey.includes(":") ? fileKey.slice(fileKey.indexOf(":") + 1) : fileKey;
  if (!path) return null;
  const fromPath = trackInfoFromFilename(path);

  if (parsed.kind === "tag-contradiction") {
    return {
      title: parsed.tags.title,
      artist: parsed.tags.artist,
      path,
      reasonKind: parsed.kind,
      tagArtistTitle: `${parsed.tags.artist} - ${parsed.tags.title}`,
    };
  }

  if (parsed.kind === "score") {
    if (parsed.threshold - parsed.score < RANKING_LABEL_SCORE_MARGIN) return null;
    const best = parsed.tags ?? parsed.file ?? fromPath;
    return {
      title: best.title,
      artist: best.artist,
      path,
      reasonKind: parsed.kind,
      tagArtistTitle: parsed.tags ? `${parsed.tags.artist} - ${parsed.tags.title}` : undefined,
    };
  }

  return {
    title: fromPath.title,
    artist: fromPath.artist,
    path,
    reasonKind: parsed.kind,
    durationMs: parsed.gotS * 1000,
    expectedDurationMs: parsed.expectedS * 1000,
  };
}
