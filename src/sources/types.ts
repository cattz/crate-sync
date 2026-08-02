import type { TrackInfo } from "../types/common.js";

export interface SourceCandidate {
  /** Unique key for rejection tracking (e.g. "local:lossless:/path/to/file.flac"). */
  sourceKey: string;
  /** Source identifier (e.g. "local:lossless", "soulseek"). */
  sourceId: string;
  /** Parsed track metadata from filename or tags. */
  trackInfo: TrackInfo;
  /**
   * Match score already computed by the source's own ranking, when the
   * source pre-ranks its results (e.g. Soulseek's multi-candidate path
   * parsing + uploader-quality tie-breaks). When every candidate in a
   * source's result carries a score, the list is presumed ranked and
   * consumers must preserve its order instead of re-sorting by score.
   */
  score?: number;
  /** Set if the file is already on disk. */
  localPath?: string;
  /** Source-specific metadata. */
  meta: Record<string, unknown>;
  quality?: {
    format?: string;
    bitRate?: number;
  };
}

export interface AcquiredFile {
  localPath: string;
  candidate: SourceCandidate;
}

export interface SearchOptions {
  /**
   * For sources that iterate multiple query strategies (Soulseek): index of
   * the first strategy to try. Sources without strategies ignore this.
   */
  strategyIndex?: number;
}

export interface AcquireContext {
  /** Playlist the track is being acquired for (destination folder naming). */
  playlistName?: string;
  /** Expected transfer size in bytes, when known (disambiguates same-named files). */
  expectedSize?: number;
  /** Milliseconds since the acquisition was initiated (for staleness checks). */
  elapsedMs?: number;
}

export type AcquireResult =
  /** File is on local disk (not yet validated) — caller validates and places. */
  | { status: "acquired"; file: AcquiredFile }
  /** Async transfer started — poll with checkAcquisition(). */
  | { status: "pending" }
  /** Temporarily blocked (e.g. per-user transfer limit) — retry later. */
  | { status: "deferred"; reason: string }
  | { status: "failed"; reason: string };

/** Bookkeeping from a source's most recent search (diagnostics, query strategies). */
export interface SourceSearchInfo {
  /** Query strategy that produced the results, if any. */
  strategy?: string;
  /** All strategies tried and their result counts. */
  strategyLog?: Array<{ label: string; query: string; resultCount: number }>;
  /** Human-readable filter/ranking diagnostics. */
  diagnostics?: string;
}

export type AcquisitionCheck =
  /** File is on disk and stable — caller validates and places. */
  | { state: "ready"; localPath: string }
  | { state: "in_progress" }
  /** File found but still being written — check again next cycle. */
  | { state: "unstable"; localPath: string }
  /** Transfer will not complete on its own (queued forever, errored, vanished). */
  | { state: "stuck"; reason: string };

export interface TrackSource {
  readonly id: string;
  readonly name: string;
  /**
   * True when acquire() resolves to "acquired" or "failed" in one call
   * (file already on local disk). False for network sources whose
   * acquisitions complete asynchronously via checkAcquisition().
   */
  readonly synchronous: boolean;
  /**
   * Give up on an in-flight acquisition after this long. Only meaningful
   * for async sources; the scanner falls back to a global default when unset.
   */
  readonly acquireTimeoutMs?: number;
  /**
   * Bookkeeping from the most recent search() call — lets callers report
   * diagnostics even when the search returned no candidates.
   */
  lastSearchInfo?: SourceSearchInfo;
  /** Check whether this source is reachable (e.g. volume mounted, slskd logged in). */
  isAvailable(): Promise<boolean>;
  /**
   * Wait up to maxWaitMs for the source to become available (e.g. slskd
   * reconnecting to the network). Sources without a meaningful wait omit it.
   */
  waitForAvailability?(maxWaitMs: number): Promise<boolean>;
  /** Search for candidates matching the given track. */
  search(track: TrackInfo, trackId: string, opts?: SearchOptions): Promise<SourceCandidate[]>;
  /** Acquire a candidate: copy/move a local file, or start a network transfer. */
  acquire(candidate: SourceCandidate, ctx?: AcquireContext): Promise<AcquireResult>;
  /** Poll an async acquisition started by acquire(). */
  checkAcquisition?(candidate: SourceCandidate, ctx?: AcquireContext): Promise<AcquisitionCheck>;
  /** Best-effort cancel of an in-flight async acquisition (free remote queue slots). */
  cancelAcquisition?(candidate: SourceCandidate): Promise<void>;
}
