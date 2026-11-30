import { isPlaceholderArtist } from "../matching/tag-candidates.js";
import {
  mkdirSync,
  renameSync,
  copyFileSync,
  unlinkSync,
  existsSync,
  readdirSync,
  statSync,
  rmdirSync,
} from "node:fs";
import { extname, join, basename, dirname } from "node:path";
import { parseFile } from "music-metadata";
import crypto from "node:crypto";
import type {
  SoulseekConfig,
  DownloadConfig,
  LexiconConfig,
  MatchingConfig,
} from "../config.js";
import type { TrackInfo, MatchBreakdown } from "../types/common.js";
import type { SlskdFile } from "../types/soulseek.js";
import type { IRejectionRepository } from "../ports/repositories.js";
import { SoulseekService } from "./soulseek-service.js";
import { FuzzyMatchStrategy } from "../matching/fuzzy.js";
import { normalizeArtist, artistTokens } from "../matching/normalize.js";
import {
  trackInfoCandidatesFromFilename,
  trackInfoFromFilename,
} from "../matching/filename-candidates.js";
import { rankSearchFiles, buildFileKey, type RankedResult } from "../matching/ranking.js";
import { createLogger } from "../utils/logger.js";
import { generateSearchQueries, type QueryStrategy } from "../search/query-builder.js";
import { getDb } from "../db/client.js";
import { DrizzleRejectionRepository } from "../db/repositories/index.js";

const log = createLogger("download");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Database = ReturnType<typeof getDb>;

export type ValidationStrictness = "strict" | "moderate" | "lenient";

export type { RankedResult };
export { buildFileKey };

export type VerifyStatus = "passed" | "suspect" | "failed";
export type VerifyMethod = "tags" | "path" | "fingerprint" | "manual";

/**
 * Margin above the validation threshold below which a passing verdict is
 * downgraded to "suspect": placed, but flagged for later re-verification.
 */
export const SUSPECT_MARGIN = 0.1;

export const NO_TAGS_REASON =
  "File has no embedded title/artist tags — matched on filename only; Lexicon would have no metadata to display";

/** The one weak path-only pass that is still placed: no tags, artist known from the path. */
function isUntaggedWithKnownArtist(reason: string | undefined, artistUnknown: boolean | undefined): boolean {
  return reason === NO_TAGS_REASON && !artistUnknown;
}

/**
 * Outcome of validating a downloaded file against its expected track.
 * `valid` gates placement (true for passed and for the suspects still placed, see bg92);
 * the rest is evidence persisted on the download row (bg57).
 */
export interface ValidationVerdict {
  valid: boolean;
  status: VerifyStatus;
  /** Best match score; null when strictness is lenient (no matching done). */
  score: number | null;
  /**
   * Evidence source of the winning candidate; null in lenient mode.
   * verifyDownload produces "tags"/"path"; the library_verify job may
   * upgrade to "fingerprint", the review flow settles as "manual".
   */
  method: VerifyMethod | null;
  detail: {
    strictness: ValidationStrictness;
    threshold: number | null;
    /** score - threshold for passes; null when not applicable. */
    margin: number | null;
    /** The candidate TrackInfo that won the match, if any. */
    winner: TrackInfo | null;
    /** Raw audio tags as read from the file, if any. */
    tags: { title: string; artist: string; album?: string } | null;
    breakdown?: MatchBreakdown;
    /** Failure or suspicion reason. */
    reason?: string;
  };
}

/** Column values for persisting a verdict on a downloads row. */
export function verdictColumns(verdict: ValidationVerdict): {
  verifyStatus: VerifyStatus;
  verifyScore: number | null;
  verifyMethod: VerifyMethod | null;
  verifyDetail: string;
  verifiedAt: number;
} {
  return {
    verifyStatus: verdict.status,
    verifyScore: verdict.score,
    verifyMethod: verdict.method,
    verifyDetail: JSON.stringify(verdict.detail),
    verifiedAt: Date.now(),
  };
}

export interface DownloadResult {
  trackId: string;
  success: boolean;
  filePath?: string;
  error?: string;
  /** Which query strategy succeeded (if any). */
  strategy?: string;
  /** All strategies tried and their result counts. */
  strategyLog?: Array<{ label: string; query: string; resultCount: number }>;
  /** Verification verdict for the placed file (present when validated). */
  verdict?: ValidationVerdict;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Remove characters that are unsafe in file/directory names. */
function sanitize(name: string): string {
  return name
    .replace(/[/:*?"<>|\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Moved to src/matching/ (bg80) so the eval harness can replay search-time
// ranking; re-exported for existing importers.
export { trackInfoCandidatesFromFilename };

/** Get the file extension (lowercase, without dot) from a filename. */
/** True when both exist with different sizes; false when either can't be read. */
function isDifferentFile(a: string, b: string): boolean {
  try {
    return statSync(a).size !== statSync(b).size;
  } catch {
    return false;
  }
}

function getExtension(filename: string): string {
  const ext = extname(filename).toLowerCase();
  return ext.startsWith(".") ? ext.slice(1) : ext;
}

/**
 * Whether two artist strings name confidently-different artists — the tag
 * side of the tag-contradiction veto. Mirrors the matcher's own artist
 * agreement (bg56): a shared normalized token, or one containing the other,
 * counts as the SAME artist (collabs, "feat." credits, remix originals). Only
 * genuinely disjoint names return true, so the veto never fires on a credit
 * difference.
 */
function artistsConfidentlyDiffer(tagArtist: string, expectedArtist: string): boolean {
  const a = normalizeArtist(tagArtist);
  const b = normalizeArtist(expectedArtist);
  if (!a || !b) return false; // an unknown side is not a contradiction
  if (a === b || a.includes(b) || b.includes(a)) return false; // containment floor
  const expectedTokens = new Set(artistTokens(expectedArtist));
  if (artistTokens(tagArtist).some((t) => expectedTokens.has(t))) return false; // shared token
  return true;
}

/**
 * Cooldown for transient rejections (download timeout, network error,
 * peer rejection). The candidate becomes eligible again after this window —
 * the user may simply have been offline or their queue full.
 * Validation failures remain permanent (no expiry).
 */
export const TRANSIENT_REJECTION_COOLDOWN_MS = 24 * 3600_000;

// ---------------------------------------------------------------------------
// DownloadService
// ---------------------------------------------------------------------------

export class DownloadService {
  private readonly rejections: IRejectionRepository;
  private readonly soulseek: SoulseekService;
  private readonly matcher: FuzzyMatchStrategy;
  private readonly allowedFormats: Set<string>;
  private readonly minBitrate: number;
  private readonly concurrency: number;
  private readonly downloadRoot: string;
  private readonly slskdDownloadDir: string;
  private readonly validationStrictness: ValidationStrictness;

  /** Create a DownloadService from a raw DB handle (convenience factory). */
  static fromDb(
    db: Database,
    soulseekConfig: SoulseekConfig,
    downloadConfig: DownloadConfig,
    lexiconConfig: LexiconConfig,
    matchingConfig?: MatchingConfig,
  ): DownloadService {
    return new DownloadService(
      new DrizzleRejectionRepository(db),
      soulseekConfig,
      downloadConfig,
      lexiconConfig,
      matchingConfig,
    );
  }

  constructor(
    rejections: IRejectionRepository,
    soulseekConfig: SoulseekConfig,
    downloadConfig: DownloadConfig,
    lexiconConfig: LexiconConfig,
    matchingConfig?: MatchingConfig,
  ) {
    this.rejections = rejections;
    this.soulseek = new SoulseekService(soulseekConfig);
    this.matcher = new FuzzyMatchStrategy({
      autoAcceptThreshold: matchingConfig?.autoAcceptThreshold ?? 0.9,
      reviewThreshold: matchingConfig?.reviewThreshold ?? 0.7,
      context: "soulseek",
      weights: matchingConfig?.soulseekWeights,
      artistRejectThreshold: 0.3,
    });
    this.allowedFormats = new Set(
      downloadConfig.formats.map((f) => f.toLowerCase()),
    );
    this.minBitrate = downloadConfig.minBitrate;
    this.concurrency = downloadConfig.concurrency;
    this.downloadRoot = lexiconConfig.downloadRoot;
    this.slskdDownloadDir = soulseekConfig.downloadDir;
    this.validationStrictness = downloadConfig.validationStrictness;
  }

  // -------------------------------------------------------------------------
  // Rejection memory
  // -------------------------------------------------------------------------

  /**
   * Get all rejected file keys for a track in the source_acquisition context.
   */
  private getRejectionsForTrack(trackId: string): Set<string> {
    return this.rejections.findFileKeysByTrackAndContext(trackId, "source_acquisition");
  }

  /**
   * Record a rejection for a Soulseek file so it won't be tried again.
   * Pass expiresAt (ms epoch) for a transient cooldown; omit for permanent.
   */
  async recordRejection(
    trackId: string,
    fileKey: string,
    reason: string,
    expiresAt?: number,
  ): Promise<void> {
    this.rejections.insert({
      trackId,
      context: "source_acquisition",
      fileKey,
      reason,
      expiresAt: expiresAt ?? null,
    });
  }

  // -------------------------------------------------------------------------
  // Ranking
  // -------------------------------------------------------------------------

  /**
   * Filter by format/bitrate and rank files using fuzzy matching.
   * Filters out previously rejected files for the given track.
   */
  rankResults(
    files: SlskdFile[],
    track: TrackInfo,
    trackId: string,
  ): { ranked: RankedResult[]; diagnostics: string } {
    // The decision itself is a pure function shared with the backtest (bg88).
    const { ranked, counts } = rankSearchFiles(files, track, {
      matcher: this.matcher,
      allowedFormats: this.allowedFormats,
      minBitrate: this.minBitrate,
      rejectedKeys: this.getRejectionsForTrack(trackId),
    });

    const diag = [
      `${counts.total} results`,
      counts.rejection > 0 ? `${counts.rejection} filtered by rejection memory` : null,
      counts.format > 0 ? `${counts.format} filtered by format` : null,
      counts.bitrate > 0 ? `${counts.bitrate} filtered by bitrate (<${this.minBitrate}kbps)` : null,
      counts.artist > 0 ? `${counts.artist} rejected by artist mismatch` : null,
      `${ranked.length} candidates`,
    ].filter(Boolean).join(", ");

    return { ranked, diagnostics: diag };
  }

  // -------------------------------------------------------------------------
  // Search
  // -------------------------------------------------------------------------

  /**
   * Search Soulseek for a track using multi-strategy query builder.
   * Tries strategies in order (starting at startIndex), stopping at the
   * first that returns viable candidates. Note: candidates already in
   * rejection memory are filtered out, so a re-search after failures
   * naturally progresses to later strategies without an explicit index.
   */
  async searchAndRank(
    track: TrackInfo,
    trackId: string,
    startIndex = 0,
  ): Promise<{
    ranked: RankedResult[];
    diagnostics: string;
    strategy?: string;
    strategyLog: Array<{ label: string; query: string; resultCount: number }>;
  }> {
    const strategies = generateSearchQueries(track).slice(startIndex);
    const strategyLog: Array<{ label: string; query: string; resultCount: number }> = [];

    for (const strategy of strategies) {
      log.debug(`Searching Soulseek [${strategy.label}]`, { query: strategy.query });
      const files = await this.soulseek.rateLimitedSearch(strategy.query);
      log.debug(`Search returned ${files.length} files [${strategy.label}]`, { query: strategy.query });

      const result = this.rankResults(files, track, trackId);
      strategyLog.push({ label: strategy.label, query: strategy.query, resultCount: result.ranked.length });

      if (result.ranked.length > 0) {
        log.debug(`Strategy "${strategy.label}" succeeded`, {
          query: strategy.query,
          candidates: result.ranked.length,
        });

        // Log top candidates for debugging
        for (const r of result.ranked.slice(0, 5)) {
          const cand = trackInfoFromFilename(r.file.filename);
          log.debug(`Candidate`, {
            score: r.score,
            filename: r.file.filename,
            parsedTitle: cand.title,
            parsedArtist: cand.artist,
            bitrate: r.file.bitRate,
            username: r.file.username,
          });
        }

        return { ...result, strategy: strategy.label, strategyLog };
      }

      log.debug(`Strategy "${strategy.label}" returned 0 candidates, trying next`, {
        query: strategy.query,
        total: files.length,
      });
    }

    // All strategies exhausted
    const lastDiag = `0 results across ${strategies.length} strategies`;
    return { ranked: [], diagnostics: lastDiag, strategyLog };
  }

  // -------------------------------------------------------------------------
  // Validation (configurable strictness)
  // -------------------------------------------------------------------------

  /**
   * Verify a downloaded file's audio metadata against expected track info and
   * return a full verdict (persisted on the download row by callers).
   * Failure behavior depends on this.validationStrictness; failed verdicts
   * also record a rejection, like the old boolean validateDownload did.
   */
  async verifyDownload(
    filePath: string,
    expected: TrackInfo,
    trackId: string,
    file: SlskdFile,
    options: { recordRejection?: boolean } = {},
  ): Promise<ValidationVerdict> {
    const fileKey = buildFileKey(file.username, file.filename);
    const strictness = this.validationStrictness;
    const shouldRecord = options.recordRejection ?? true;

    const fail = async (
      reason: string,
      score: number | null = null,
      extra: Partial<ValidationVerdict["detail"]> = {},
    ): Promise<ValidationVerdict> => {
      if (shouldRecord) await this.recordRejection(trackId, fileKey, reason);
      return {
        valid: false,
        status: "failed",
        score,
        method: null,
        detail: { strictness, threshold: null, margin: null, winner: null, tags: null, reason, ...extra },
      };
    };

    if (strictness === "lenient") {
      try {
        await parseFile(filePath);
        return {
          valid: true,
          status: "passed",
          score: null,
          method: null,
          detail: { strictness, threshold: null, margin: null, winner: null, tags: null },
        };
      } catch {
        return fail("Corrupt or unreadable audio file (lenient mode)");
      }
    }

    try {
      const metadata = await parseFile(filePath);
      const { common } = metadata;

      const durationMs = metadata.format.duration
        ? Math.round(metadata.format.duration * 1000)
        : undefined;

      // Build candidates from multiple sources — pick the best match
      const candidates: TrackInfo[] = [];

      // 1. Audio tags
      const tagTrack: TrackInfo = {
        title: common.title ?? "",
        artist: common.artist ?? "",
        album: common.album ?? undefined,
        durationMs,
      };
      const hasTags = Boolean(tagTrack.title || tagTrack.artist);
      if (hasTags) candidates.push(tagTrack);

      // 2. Remix fallback: "OriginalArtist - Title" in tag title field
      const titleDash = (common.title ?? "").indexOf(" - ");
      let remixTagTrack: TrackInfo | undefined;
      if (titleDash > 0) {
        remixTagTrack = {
          ...tagTrack,
          artist: (common.title ?? "").slice(0, titleDash).trim(),
          title: (common.title ?? "").slice(titleDash + 3).trim(),
        };
        candidates.push(remixTagTrack);
      }

      // 3. Filename/path-derived info (sometimes better than tags) — includes
      // directory-based candidates so untagged album rips validate correctly
      const fnCandidates = trackInfoCandidatesFromFilename(file.filename);
      for (const fnCandidate of fnCandidates) {
        candidates.push({ ...fnCandidate, durationMs });
      }
      const fnTrack = fnCandidates[0] ?? { title: "", artist: "" };

      const rawTags = hasTags
        ? { title: tagTrack.title, artist: tagTrack.artist, album: tagTrack.album }
        : null;

      if (candidates.length === 0) {
        return fail("No metadata or filename info to validate against");
      }

      // Match all candidates, use best score
      const matches = this.matcher.match(expected, candidates);
      const bestScore = matches.length > 0 ? matches[0].score : 0;
      const bestCandidate = matches.length > 0 ? matches[0].candidate : tagTrack;
      const breakdown = matches.length > 0 ? matches[0].breakdown : undefined;
      const method: "tags" | "path" =
        bestCandidate === tagTrack || bestCandidate === remixTagTrack ? "tags" : "path";
      // How well the EMBEDDED TAGS agree with the expected track — this is
      // what Lexicon actually reads. 0 when the tags scored below the matcher
      // floor (strong disagreement) or aren't present.
      const tagScore =
        matches.find((m) => m.candidate === tagTrack || m.candidate === remixTagTrack)?.score ?? 0;

      const threshold = strictness === "strict" ? 0.7 : 0.5;
      const tagInfo = `tags: "${tagTrack.artist} - ${tagTrack.title}", file: "${fnTrack.artist} - ${fnTrack.title}"`;
      const failDetail = { threshold, winner: bestCandidate, tags: rawTags, breakdown };

      const durationFail = async (diffMs: number) => {
        const diffSec = (diffMs / 1000).toFixed(1);
        return fail(
          `Duration mismatch: ${diffSec}s difference (expected ${(expected.durationMs! / 1000).toFixed(0)}s, got ${(durationMs! / 1000).toFixed(0)}s)`,
          bestScore,
          failDetail,
        );
      };

      if (strictness === "strict") {
        if (bestScore < threshold) {
          return fail(
            `Score ${bestScore.toFixed(2)} below threshold ${threshold.toFixed(2)} (strict) — ${tagInfo}`,
            bestScore,
            failDetail,
          );
        }

        // Check duration within 5 seconds if both are known. A duration of 0
        // means "unknown" (file-imported tracks store 0, the column is NOT
        // NULL) — never a real 0s track — so don't treat it as a mismatch.
        if (expected.durationMs && durationMs) {
          const diffMs = Math.abs(expected.durationMs - durationMs);
          if (diffMs > 5000) return durationFail(diffMs);
        }
      } else {
        // Moderate mode
        if (!metadata.format.codec) {
          return fail("No audio codec detected in file metadata");
        }

        if (bestScore <= threshold) {
          return fail(
            `Score ${bestScore.toFixed(2)} below threshold ${threshold.toFixed(2)} (moderate) — ${tagInfo}`,
            bestScore,
            failDetail,
          );
        }

        // Reject large duration mismatches (>30s) even in moderate mode.
        // A duration of 0 means "unknown" (see strict mode note above).
        if (expected.durationMs && durationMs) {
          const diffMs = Math.abs(expected.durationMs - durationMs);
          if (diffMs > 30_000) return durationFail(diffMs);
        }
      }

      // Tag-contradiction veto: the pass rests on an unknown-artist path
      // candidate (matched on filename/title), but the file's embedded tags
      // confidently name a DIFFERENT artist. The tags are positive evidence
      // this is the wrong recording — e.g. expected "Jasno Swarez - 360" but
      // the file is tagged "Charli xcx - 360", or a "José Junior - Dust"
      // folder holding a Fleetwood Mac track. Fail it rather than place on the
      // filename alone (the suspect flag below is for tags that merely fail to
      // corroborate; these actively contradict). Collab/credit differences are
      // safe: artistsConfidentlyDiffer mirrors the matcher's shared-token and
      // containment floors, and placeholder tags (Various Artists) are skipped.
      if (
        hasTags &&
        method === "path" &&
        breakdown?.artistUnknown &&
        !isPlaceholderArtist(tagTrack.artist) &&
        artistsConfidentlyDiffer(tagTrack.artist, expected.artist)
      ) {
        return fail(
          `Tag contradiction: file tags name a different artist (tags: "${tagTrack.artist} - ${tagTrack.title}") — placed on filename only, likely the wrong recording`,
          bestScore,
          failDetail,
        );
      }

      // Passed — downgrade to "suspect" when the pass rests on weak evidence.
      // Lexicon organizes/displays by the EMBEDDED TAGS, so a file that only
      // matches on its filename while its tags say otherwise (or has no tags)
      // would import into the library mislabeled — flag it for review rather
      // than accept silently.
      const margin = bestScore - threshold;
      let status: VerifyStatus = "passed";
      let reason: string | undefined;
      if (margin < SUSPECT_MARGIN) {
        status = "suspect";
        reason = `Passed within ${SUSPECT_MARGIN} of threshold (score ${bestScore.toFixed(2)}, threshold ${threshold.toFixed(2)})`;
      } else if (!hasTags) {
        status = "suspect";
        reason = NO_TAGS_REASON;
      } else if (method === "path" && tagScore < threshold) {
        status = "suspect";
        reason = `Filename matches but embedded tags disagree (tags: "${tagTrack.artist} - ${tagTrack.title}", score ${tagScore.toFixed(2)}) — Lexicon reads the tags`;
      } else if (breakdown?.artistUnknown) {
        status = "suspect";
        reason = "Winning candidate has unknown artist — matched on title/duration only";
      }

      // Weak path-only passes are not placed (bg92). Audio fingerprints of
      // 69 such placements said 54 were another recording; the one group
      // that held up (0 wrong of 7) is an untagged file whose PATH names the
      // artist, so that group is still placed as suspect. The rest fail,
      // which records a rejection and lets the next candidate be tried.
      if (
        status === "suspect" &&
        method === "path" &&
        !isUntaggedWithKnownArtist(reason, breakdown?.artistUnknown)
      ) {
        return fail(`Weak evidence, not placed: ${reason}`, bestScore, failDetail);
      }

      log.debug(`Validation ${status} (${strictness})`, { score: bestScore, source: method });
      return {
        valid: true,
        status,
        score: bestScore,
        method,
        detail: {
          strictness,
          threshold,
          margin,
          winner: bestCandidate,
          tags: rawTags,
          breakdown,
          reason,
        },
      };
    } catch {
      return fail("Corrupt or unreadable audio file");
    }
  }

  // -------------------------------------------------------------------------
  // Acquire, move, find
  // -------------------------------------------------------------------------

  /**
   * Check if file already exists in slskd downloads, otherwise download it.
   * Then validate and move to playlist folder.
   */
  async acquireAndMove(
    file: SlskdFile,
    track: TrackInfo,
    playlistName: string,
    dbTrackId: string,
  ): Promise<DownloadResult> {
    try {
      const { username, filename, size } = file;

      // Check if the file already exists from a previous run
      let tempPath = this.findDownloadedFile(username, filename);

      if (tempPath) {
        log.debug(`File already in downloads, skipping download`, { filename, tempPath });
      } else {
        // Pass destination so slskd organizes files by playlist folder
        const sanitized = playlistName.replace(/[/:*?"<>|\\]/g, " ").replace(/\s+/g, " ").trim();
        const destination = `/app/downloads/${sanitized}`;
        await this.soulseek.download(username, filename, size, destination);
        await this.soulseek.waitForDownload(username, filename);

        tempPath = this.findDownloadedFile(username, filename);
        if (!tempPath) {
          return {
            trackId: dbTrackId,
            success: false,
            error: `Downloaded file not found in slskd download dir for: ${filename}`,
          };
        }
      }

      const verdict = await this.verifyDownload(tempPath, track, dbTrackId, file);
      if (!verdict.valid) {
        // Look up the rejection reason we just recorded
        const fileKey = buildFileKey(file.username, file.filename);
        const reason = this.rejections.findReason(dbTrackId, "source_acquisition", fileKey)
          ?? "Unknown validation failure";
        return {
          trackId: dbTrackId,
          success: false,
          filePath: tempPath,
          error: `Validation failed: ${reason}`,
          verdict,
        };
      }

      const finalPath = this.moveToPlaylistFolder(tempPath, playlistName, track);
      return {
        trackId: dbTrackId,
        success: true,
        filePath: finalPath,
        verdict,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Download errors (timeout, network, peer rejection) are transient —
      // record a cooldown rejection so the candidate is skipped on
      // fallback/retry but becomes eligible again after the cooldown.
      const fileKey = buildFileKey(file.username, file.filename);
      await this.recordRejection(
        dbTrackId,
        fileKey,
        `Download failed: ${message}`,
        Date.now() + TRANSIENT_REJECTION_COOLDOWN_MS,
      );
      return {
        trackId: dbTrackId,
        success: false,
        error: message,
      };
    }
  }

  /**
   * Move a validated file to its final location:
   * <downloadRoot>/<playlistName>/<Artist> - <Title>.<ext>
   */
  moveToPlaylistFolder(
    tempPath: string,
    playlistName: string,
    track: TrackInfo,
  ): string {
    const ext = getExtension(tempPath);
    const safeName = `${sanitize(track.artist)} - ${sanitize(track.title)}`;
    const destDir = join(this.downloadRoot, sanitize(playlistName));
    // Never overwrite a different file already placed under this name: it
    // may be imported in Lexicon (cues, tags), e.g. a version stand-in
    // whose requested version just arrived (iva7). Same size = same file,
    // re-placed (bg75), so that one still overwrites.
    let destPath = join(destDir, `${safeName}.${ext}`);
    for (let n = 2; n < 100 && existsSync(destPath) && isDifferentFile(tempPath, destPath); n++) {
      destPath = join(destDir, `${safeName} (${n}).${ext}`);
    }

    // Create directory if needed
    if (!existsSync(destDir)) {
      mkdirSync(destDir, { recursive: true });
    }

    // Try rename first (same filesystem), fall back to copy+delete (cross-device)
    try {
      renameSync(tempPath, destPath);
    } catch {
      copyFileSync(tempPath, destPath);
      unlinkSync(tempPath);
    }

    // Clean up empty source directory after move
    this.cleanupEmptyDir(dirname(tempPath));

    return destPath;
  }

  /**
   * Delete a download file by its filesystem path.
   * Returns true if deleted, false if not found.
   */
  deleteDownloadFile(filePath: string): boolean {
    if (!existsSync(filePath)) return false;
    try {
      unlinkSync(filePath);
      // Also clean up the parent directory if now empty
      this.cleanupEmptyDir(dirname(filePath));
      return true;
    } catch (err) {
      log.warn(`Failed to delete file`, { filePath, error: String(err) });
      return false;
    }
  }

  /**
   * Scan the slskd download directory and remove all empty subdirectories.
   * Returns the number of directories removed.
   */
  cleanupEmptyDirs(): number {
    if (!existsSync(this.slskdDownloadDir)) return 0;

    let removed = 0;
    try {
      const entries = readdirSync(this.slskdDownloadDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const subdir = join(this.slskdDownloadDir, entry.name);
        if (this.isDirEmpty(subdir)) {
          try {
            rmdirSync(subdir);
            removed++;
            log.debug(`Removed empty directory`, { dir: subdir });
          } catch {
            // ignore — might be in use
          }
        }
      }
    } catch {
      // ignore read errors
    }

    return removed;
  }

  /** Get the slskd download directory path. */
  getSlskdDownloadDir(): string {
    return this.slskdDownloadDir;
  }

  /**
   * Check if a file's size is stable (not still being written to).
   * Reads size, waits, reads again, returns true if unchanged.
   */
  async checkFileStable(filePath: string, waitMs = 5000): Promise<boolean> {
    try {
      const size1 = statSync(filePath).size;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (!existsSync(filePath)) return false;
      const size2 = statSync(filePath).size;
      return size1 === size2 && size1 > 0;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Find the local file that slskd downloaded.
   * slskd strips the @@share prefix and may append a unique suffix to avoid
   * overwrites (e.g. "file_639091878895823617.mp3"). We search the expected
   * directory for the most recent file matching the base name.
   *
   * Pass opts.playlistName to constrain the search to that playlist's
   * destination folder — without it, a same-named file belonging to a
   * DIFFERENT pending download can be claimed, validated against the wrong
   * track, and moved away (starving the other download into timeout).
   * Pass opts.expectedSize to require an exact size match (also prevents
   * grabbing a file that is still being written).
   */
  findDownloadedFile(
    _username: string,
    filename: string,
    opts?: { playlistName?: string; expectedSize?: number },
  ): string | null {
    // Extract just the filename (last segment) from the remote path
    const withoutShare = filename.replace(/^@@[^\\\/]+[\\\/]/, "");
    const normalized = withoutShare.replaceAll("\\", "/");
    const targetFilename = normalized.split("/").filter(Boolean).pop();
    if (!targetFilename) return null;

    const ext = extname(targetFilename);
    const base = basename(targetFilename, ext).toLowerCase();
    const expectedSize = opts?.expectedSize;

    const sizeOk = (path: string): boolean => {
      if (expectedSize == null) return true;
      try {
        return statSync(path).size === expectedSize;
      } catch {
        return false;
      }
    };

    // Strategy 0: playlist destination folder (downloads are initiated with
    // destination = <downloadDir>/<sanitized playlist>)
    if (opts?.playlistName) {
      const playlistDir = join(this.slskdDownloadDir, sanitize(opts.playlistName));
      const exact = join(playlistDir, targetFilename);
      if (existsSync(exact) && sizeOk(exact)) return exact;
      if (existsSync(playlistDir)) {
        const match = this.findBestMatch(playlistDir, base, ext, expectedSize);
        if (match) return match;
      }
    }

    // Strategy 1: Try last-2-segments path (slskd's default remote-folder layout)
    const segments = normalized.split("/").filter(Boolean);
    if (segments.length >= 2) {
      const expectedPath = join(this.slskdDownloadDir, segments.slice(-2).join("/"));
      if (existsSync(expectedPath) && sizeOk(expectedPath)) return expectedPath;

      // Check for suffixed variants in that directory
      const dir = dirname(expectedPath);
      if (existsSync(dir)) {
        const match = this.findBestMatch(dir, base, ext, expectedSize);
        if (match) return match;
      }
    }

    // Strategy 2: Recursive search by filename across all download
    // subdirectories. Only when no playlist context was provided — with a
    // playlist folder known, matching a same-named file elsewhere is more
    // likely to steal another download's file than to help.
    if (opts?.playlistName) return null;
    if (!existsSync(this.slskdDownloadDir)) return null;

    try {
      const dirs = readdirSync(this.slskdDownloadDir, { withFileTypes: true });
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const subdir = join(this.slskdDownloadDir, entry.name);
        const match = this.findBestMatch(subdir, base, ext, expectedSize);
        if (match) return match;
      }
    } catch {
      // ignore read errors
    }

    return null;
  }

  /**
   * Remove a directory if it is empty. Does not recurse into parent dirs
   * to avoid accidentally removing the slskd root.
   */
  private cleanupEmptyDir(dir: string): void {
    // Safety: never remove the download root itself
    if (dir === this.slskdDownloadDir || dir === this.downloadRoot) return;
    if (!existsSync(dir)) return;

    if (this.isDirEmpty(dir)) {
      try {
        rmdirSync(dir);
        log.debug(`Removed empty directory after move`, { dir });
      } catch {
        // ignore — directory might be in use
      }
    }
  }

  /** Check if a directory is empty (no files or subdirs). */
  private isDirEmpty(dir: string): boolean {
    try {
      const entries = readdirSync(dir);
      return entries.length === 0;
    } catch {
      return false;
    }
  }

  /** Find best matching file in a directory by base name and extension. */
  private findBestMatch(
    dir: string,
    baseLower: string,
    ext: string,
    expectedSize?: number,
  ): string | null {
    try {
      const candidates = readdirSync(dir)
        .filter((f) => {
          const fBase = basename(f, extname(f)).toLowerCase();
          const fExt = extname(f);
          // Match by base name (exact or with slskd suffix like _639094...)
          return fExt === ext && (fBase === baseLower || fBase.startsWith(baseLower + "_"));
        })
        .map((f) => join(dir, f))
        .filter((f) => {
          if (expectedSize == null) return true;
          try {
            return statSync(f).size === expectedSize;
          } catch {
            return false;
          }
        })
        .sort((a, b) => {
          try {
            return statSync(b).mtimeMs - statSync(a).mtimeMs;
          } catch {
            return 0;
          }
        });
      return candidates[0] ?? null;
    } catch {
      return null;
    }
  }
}
