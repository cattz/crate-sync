/**
 * Search-time ranking of Soulseek files as a PURE function (bg88): evidence
 * in, decision out, no I/O. `DownloadService.rankResults` and the backtest
 * simulator both call this, so a backtest replays exactly what production
 * ranks instead of a re-implementation of it.
 *
 * Options beyond the production defaults (duration gate, artist-evidence
 * switch) exist so candidate strategies can be backtested before they ship.
 */
import { extname } from "node:path";
import type { TrackInfo } from "../types/common.js";
import type { SlskdFile } from "../types/soulseek.js";
import type { MatchStrategy } from "./types.js";
import { rankPathCandidates } from "./filename-candidates.js";

export interface RankedResult {
  file: SlskdFile;
  score: number;
}

export interface RankOptions {
  matcher: MatchStrategy;
  /** Lowercase extensions without the dot. */
  allowedFormats: Set<string>;
  minBitrate: number;
  /** Rejection memory: `username:filepath` keys to skip. */
  rejectedKeys?: Set<string>;
  /**
   * Hard duration gate: drop a file whose slskd-reported length is known and
   * differs from the expected duration by more than this. Off when undefined
   * (production default — duration only feeds the score).
   */
  maxDurationDiffMs?: number;
  /** bg79 artist-evidence rule for artist-unknown candidates. Default true. */
  requireArtistEvidence?: boolean;
  /**
   * Drop a file whose best match scores below this (9vp2 experiment). Off when
   * undefined: production tries every match the matcher returns, in order.
   */
  minScore?: number;
}

export interface RankCounts {
  total: number;
  rejection: number;
  format: number;
  bitrate: number;
  duration: number;
  artist: number;
  /** Below `minScore` (only when that option is set). */
  score: number;
}

export interface RankOutcome {
  ranked: RankedResult[];
  /** How many files each filter removed, in filter order. */
  counts: RankCounts;
}

/** Build a rejection file_key from a Soulseek file's username and filepath. */
export function buildFileKey(username: string, filepath: string): string {
  return `${username}:${filepath}`;
}

/** Get the file extension (lowercase, without dot) from a filename. */
function getExtension(filename: string): string {
  const ext = extname(filename).toLowerCase();
  return ext.startsWith(".") ? ext.slice(1) : ext;
}

export function rankSearchFiles(
  files: SlskdFile[],
  track: TrackInfo,
  options: RankOptions,
): RankOutcome {
  const { matcher, allowedFormats, minBitrate, rejectedKeys, maxDurationDiffMs } = options;
  const counts: RankCounts = {
    total: files.length,
    rejection: 0,
    format: 0,
    bitrate: 0,
    duration: 0,
    artist: 0,
    score: 0,
  };

  // Album is deliberately not passed: the path rarely carries a reliable one.
  const expected: TrackInfo = {
    title: track.title,
    artist: track.artist,
    durationMs: track.durationMs,
  };

  const ranked: RankedResult[] = [];

  for (const file of files) {
    // 1. Rejection memory
    if (rejectedKeys?.has(buildFileKey(file.username, file.filename))) {
      counts.rejection++;
      continue;
    }
    // 2. Allowed formats
    if (!allowedFormats.has(getExtension(file.filename))) {
      counts.format++;
      continue;
    }
    // 3. Minimum bitrate (files without bitrate info pass)
    if (file.bitRate != null && file.bitRate < minBitrate) {
      counts.bitrate++;
      continue;
    }

    const durationMs = file.length != null ? file.length * 1000 : undefined;

    // 4. Optional hard duration gate. 0 means unknown on either side.
    if (
      maxDurationDiffMs != null &&
      durationMs &&
      expected.durationMs &&
      Math.abs(durationMs - expected.durationMs) > maxDurationDiffMs
    ) {
      counts.duration++;
      continue;
    }

    // 5. Score candidates from the basename AND parent directories (album
    // rips carry the artist in the path, not the filename) — best wins.
    // Artist-unknown candidates need the artist somewhere in the path (bg79).
    const matches = rankPathCandidates(matcher, expected, file.filename, durationMs, {
      requireArtistEvidence: options.requireArtistEvidence,
    });
    if (matches.length > 0) {
      if (options.minScore != null && matches[0].score < options.minScore) {
        counts.score++;
        continue;
      }
      ranked.push({ file, score: matches[0].score });
    } else {
      counts.artist++;
    }
  }

  // 6. Sort by score, breaking near-ties by uploader quality. Popular
  // tracks produce dozens of ~equal-scoring candidates; picking one behind
  // a deep queue or without a free slot stalls the download for the full
  // timeout. Scores are bucketed (0.05) so the comparator stays transitive.
  const bucket = (r: RankedResult) => Math.round(r.score * 20);
  ranked.sort((a, b) => {
    const byScore = bucket(b) - bucket(a);
    if (byScore !== 0) return byScore;

    const slotA = a.file.hasFreeUploadSlot === true ? 1 : 0;
    const slotB = b.file.hasFreeUploadSlot === true ? 1 : 0;
    if (slotA !== slotB) return slotB - slotA;

    const queueA = a.file.queueLength ?? Number.MAX_SAFE_INTEGER;
    const queueB = b.file.queueLength ?? Number.MAX_SAFE_INTEGER;
    if (queueA !== queueB) return queueA - queueB;

    const speedDiff = (b.file.uploadSpeed ?? 0) - (a.file.uploadSpeed ?? 0);
    if (speedDiff !== 0) return speedDiff;

    // Fully equal quality: exact score decides
    return b.score - a.score;
  });

  return { ranked, counts };
}
