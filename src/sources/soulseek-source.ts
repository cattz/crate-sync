import { extname } from "node:path";
import { eq, and, sql } from "drizzle-orm";
import type {
  SoulseekConfig,
  DownloadConfig,
  LexiconConfig,
  MatchingConfig,
} from "../config.js";
import type { TrackInfo } from "../types/common.js";
import type {
  TrackSource,
  SourceCandidate,
  SearchOptions,
  SourceSearchInfo,
  AcquireContext,
  AcquireResult,
  AcquisitionCheck,
} from "./types.js";
import {
  DownloadService,
  buildFileKey,
  trackInfoCandidatesFromFilename,
  type Database,
} from "../services/download-service.js";
import { SoulseekService } from "../services/soulseek-service.js";
import { getDb } from "../db/client.js";
import * as schema from "../db/schema.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("soulseek-source");

/** Max concurrent transfers per remote user — avoids "Too many files" rejections. */
export const MAX_PER_USER = 2;

/** slskd container path downloads are written under (mirrors soulseek.downloadDir on the host). */
const CONTAINER_DOWNLOAD_ROOT = "/app/downloads";

/** Shape of a Soulseek candidate's meta payload. */
export interface SoulseekCandidateMeta {
  username: string;
  filename: string;
  size: number;
  bitRate?: number;
  /** Query strategy that produced this candidate. */
  strategy?: string;
  /** Full strategy log (first candidate only). */
  strategyLog?: Array<{ label: string; query: string; resultCount: number }>;
  /** Ranking diagnostics (first candidate only). */
  diagnostics?: string;
}

function sanitize(name: string): string {
  return name
    .replace(/[/:*?"<>|\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

interface SoulseekSourceDeps {
  soulseek: SoulseekConfig;
  download: DownloadConfig;
  lexicon: LexiconConfig;
  matching?: MatchingConfig;
}

/**
 * TrackSource adapter for the Soulseek network via slskd.
 *
 * Search delegates to DownloadService.searchAndRank — the battle-tested
 * multi-strategy query iteration, rejection/format/bitrate filtering, and
 * multi-candidate path ranking with uploader-quality tie-breaks (bg50/51/52).
 * Returned candidates carry their scores, so consumers preserve the order.
 *
 * Acquisition is asynchronous: acquire() initiates the slskd transfer and
 * usually returns "pending"; completion arrives via the SignalR hub, the
 * webhook, or the download scanner polling checkAcquisition().
 */
export class SoulseekSource implements TrackSource {
  readonly id = "soulseek";
  readonly name = "Soulseek (slskd)";
  readonly synchronous = false;
  readonly acquireTimeoutMs: number;
  lastSearchInfo?: SourceSearchInfo;

  private readonly soulseek: SoulseekService;
  private readonly deps: SoulseekSourceDeps;
  private readonly remoteQueueTimeoutMs: number;
  // db and DownloadService are resolved lazily: getDb() eagerly creates the
  // DB file, so constructing a SoulseekSource (e.g. from buildSources) must
  // stay side-effect free.
  private dbOverride?: Database;
  private downloadServiceOverride?: DownloadService;

  constructor(
    deps: SoulseekSourceDeps,
    overrides: {
      db?: Database;
      soulseekService?: SoulseekService;
      downloadService?: DownloadService;
    } = {},
  ) {
    this.deps = deps;
    this.dbOverride = overrides.db;
    this.downloadServiceOverride = overrides.downloadService;
    this.soulseek = overrides.soulseekService ?? new SoulseekService(deps.soulseek);
    this.acquireTimeoutMs = deps.soulseek.downloadTimeoutMs;
    this.remoteQueueTimeoutMs = deps.soulseek.remoteQueueTimeoutMs ?? 300_000;
  }

  private get db(): Database {
    if (!this.dbOverride) this.dbOverride = getDb();
    return this.dbOverride;
  }

  private get downloadService(): DownloadService {
    if (!this.downloadServiceOverride) {
      this.downloadServiceOverride = DownloadService.fromDb(
        this.db,
        this.deps.soulseek,
        this.deps.download,
        this.deps.lexicon,
        this.deps.matching,
      );
    }
    return this.downloadServiceOverride;
  }

  async isAvailable(): Promise<boolean> {
    return this.soulseek.isConnected();
  }

  async waitForAvailability(maxWaitMs: number): Promise<boolean> {
    return this.soulseek.waitForConnection(maxWaitMs);
  }

  async search(
    track: TrackInfo,
    trackId: string,
    opts?: SearchOptions,
  ): Promise<SourceCandidate[]> {
    const { ranked, diagnostics, strategy, strategyLog } =
      await this.downloadService.searchAndRank(track, trackId, opts?.strategyIndex ?? 0);

    this.lastSearchInfo = { strategy, strategyLog, diagnostics };

    return ranked.map((r, i) => {
      const meta: SoulseekCandidateMeta = {
        username: r.file.username,
        filename: r.file.filename,
        size: r.file.size,
        bitRate: r.file.bitRate,
        strategy,
      };
      if (i === 0) {
        meta.strategyLog = strategyLog;
        meta.diagnostics = diagnostics;
      }
      return {
        sourceId: this.id,
        sourceKey: buildFileKey(r.file.username, r.file.filename),
        trackInfo:
          trackInfoCandidatesFromFilename(r.file.filename)[0] ?? {
            title: r.file.filename,
            artist: "",
          },
        score: r.score,
        meta: meta as unknown as Record<string, unknown>,
        quality: {
          format: extname(r.file.filename).slice(1).toLowerCase() || undefined,
          bitRate: r.file.bitRate,
        },
      };
    });
  }

  async acquire(
    candidate: SourceCandidate,
    ctx?: AcquireContext,
  ): Promise<AcquireResult> {
    const { username, filename, size } = this.candidateMeta(candidate);

    if (this.userAtLimit(username)) {
      return {
        status: "deferred",
        reason: `User ${username} at per-user transfer limit (${MAX_PER_USER})`,
      };
    }

    // Initiate the transfer (fire-and-forget). Destination = playlist folder
    // inside the slskd container so files arrive organized (slskd bg02).
    const destination = ctx?.playlistName
      ? `${CONTAINER_DOWNLOAD_ROOT}/${sanitize(ctx.playlistName)}`
      : undefined;

    try {
      await this.soulseek.download(username, filename, size, destination);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`Failed to initiate download, may already be queued`, {
        filename,
        error: message,
      });
    }

    // The file may already be on disk from an earlier transfer of the same
    // candidate — hand it back immediately instead of waiting for the scanner.
    const tempPath = this.downloadService.findDownloadedFile(username, filename, {
      playlistName: ctx?.playlistName ?? "Unknown",
      expectedSize: ctx?.expectedSize ?? size,
    });

    if (tempPath) {
      return { status: "acquired", file: { localPath: tempPath, candidate } };
    }

    return { status: "pending" };
  }

  async checkAcquisition(
    candidate: SourceCandidate,
    ctx?: AcquireContext,
  ): Promise<AcquisitionCheck> {
    const { username, filename } = this.candidateMeta(candidate);

    const filePath = this.downloadService.findDownloadedFile(username, filename, {
      playlistName: ctx?.playlistName ?? "Unknown",
    });

    if (filePath) {
      const stable = await this.downloadService.checkFileStable(filePath);
      return stable
        ? { state: "ready", localPath: filePath }
        : { state: "unstable", localPath: filePath };
    }

    // Past the queue grace period: ask slskd whether the transfer is actually
    // moving. A transfer still remotely queued (or errored with a missed
    // FAILED event, or vanished) is better rotated now than after the full
    // download timeout (bg64).
    const elapsed = ctx?.elapsedMs ?? 0;
    if (elapsed > this.remoteQueueTimeoutMs) {
      const transfer = await this.soulseek.getTransfer(username, filename);
      const state = (transfer?.state ?? "").toLowerCase();
      const stuck =
        !transfer ||
        ((transfer.bytesTransferred ?? 0) === 0 &&
          (state.includes("queued") ||
            state.includes("errored") ||
            state.includes("cancelled") ||
            state.includes("rejected")));

      if (stuck) {
        return {
          state: "stuck",
          reason: transfer
            ? `Stuck in "${transfer.state}" for ${Math.round(elapsed / 60_000)}min without progress`
            : `Transfer missing from slskd after ${Math.round(elapsed / 60_000)}min`,
        };
      }
    }

    return { state: "in_progress" };
  }

  /**
   * Best-effort cancel of the underlying slskd transfer so it stops
   * consuming the remote user's queue slots.
   */
  async cancelAcquisition(candidate: SourceCandidate): Promise<void> {
    const { username, filename } = this.candidateMeta(candidate);
    await this.soulseek.cancelDownload(username, filename);
  }

  /** Rebuild a SourceCandidate from persisted download-row columns. */
  static candidateFromRow(row: {
    sourceKey?: string | null;
    slskdUsername?: string | null;
    slskdFilename?: string | null;
    meta?: Record<string, unknown>;
  }): SourceCandidate | null {
    const username = row.slskdUsername ?? undefined;
    const filename = row.slskdFilename ?? undefined;
    if (!username || !filename) return null;
    return {
      sourceId: "soulseek",
      sourceKey: row.sourceKey ?? buildFileKey(username, filename),
      trackInfo:
        trackInfoCandidatesFromFilename(filename)[0] ?? { title: filename, artist: "" },
      meta: { username, filename, size: 0, ...(row.meta ?? {}) },
    };
  }

  // --- Private ---

  private candidateMeta(candidate: SourceCandidate): SoulseekCandidateMeta {
    return candidate.meta as unknown as SoulseekCandidateMeta;
  }

  private userAtLimit(username: string): boolean {
    const active = this.db
      .select({ count: sql<number>`count(*)` })
      .from(schema.downloads)
      .where(
        and(
          eq(schema.downloads.slskdUsername, username),
          eq(schema.downloads.status, "downloading"),
        ),
      )
      .get();
    return (active?.count ?? 0) >= MAX_PER_USER;
  }
}
