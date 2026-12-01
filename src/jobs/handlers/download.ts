import { eq, and, ne, desc } from "drizzle-orm";
import { samePlaylist, playlistGone } from "./search.js";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import {
  DownloadService,
  buildFileKey,
  verdictColumns,
} from "../../services/download-service.js";
import type { SourceCandidate } from "../../sources/types.js";
import { getSourceById } from "../../sources/registry.js";
import {
  filterRejectedCandidates,
  createNextAttemptJob,
  type StoredCandidate,
} from "../candidate-rotation.js";
import { completeJob } from "../runner.js";
import { createLogger } from "../../utils/logger.js";

/** Delay before a deferred download job is re-claimed. */
const DEFER_DELAY_MS = 30_000;

const log = createLogger("download-handler");

interface DownloadPayload {
  trackId: string;
  playlistId: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  /** Source the candidates came from. Older payloads omit it (Soulseek). */
  sourceId?: string;
  /** Ranked candidates for rotation. Older payloads carry only `file`. */
  candidates?: StoredCandidate[];
  file?: StoredCandidate;
  score?: number;
  strategy?: string;
  /** Version-strict search for a stand-in (iva7). */
  upgradeOf?: string;
}

/** Rebuild the SourceCandidate for a stored (slim) Soulseek candidate. */
function toSourceCandidate(sourceId: string, c: StoredCandidate): SourceCandidate {
  return {
    sourceId,
    sourceKey: buildFileKey(c.username, c.filename),
    trackInfo: { title: c.filename, artist: "" },
    meta: { username: c.username, filename: c.filename, size: c.size, bitRate: c.bitRate },
  };
}

/**
 * Fire-and-forget download handler, source-agnostic.
 *
 * Picks the best viable candidate (skipping rejected files) and asks the
 * source to acquire it. A "deferred" result (e.g. per-user transfer limit)
 * rotates to the next candidate, or requeues the job when every candidate
 * is deferred. An "acquired" result (file already on disk) validates and
 * completes immediately; "pending" records the download as "downloading"
 * for the SignalR hub / webhook / background scanner to complete.
 */
export async function handleDownload(job: Job, config: Config): Promise<void> {
  const payload: DownloadPayload = JSON.parse(job.payload ?? "{}");
  const db = getDb();

  // Before any transfer starts: the downloads row couldn't be written (v5af)
  if (playlistGone(db, payload.playlistId)) {
    log.info(`Download skipped: its playlist no longer exists`, { trackId: payload.trackId, playlistId: payload.playlistId });
    completeJob(job.id, { trackId: payload.trackId, status: "playlist_gone" });
    return;
  }

  const sourceId = payload.sourceId ?? "soulseek";
  const source = getSourceById(config, sourceId);
  if (!source) {
    completeJob(job.id, { trackId: payload.trackId, status: "source_not_configured", sourceId });
    return;
  }

  // Candidate list — new payloads carry several; old ones just `file`
  const allCandidates: StoredCandidate[] =
    payload.candidates && payload.candidates.length > 0
      ? payload.candidates
      : payload.file
        ? [payload.file]
        : [];

  // Drop candidates rejected since the search ran (validation failures,
  // timeout cooldowns)
  const viable = filterRejectedCandidates(db, payload.trackId, allCandidates);

  if (viable.length === 0) {
    // Nothing usable left — hand back to the search pipeline
    createNextAttemptJob(db, payload, []);
    completeJob(job.id, {
      trackId: payload.trackId,
      status: "no_viable_candidates",
      rotatedTo: "search",
    });
    return;
  }

  // Look up playlist name (destination folder + file-claim scoping)
  const playlist = await db.query.playlists.findFirst({
    where: eq(schema.playlists.id, payload.playlistId),
  });
  const playlistName = playlist?.name ?? "Unknown";

  // Try candidates in rank order; the source defers ones it can't start
  // right now (per-user concurrency limit) so a candidate from a user with
  // a free slot is preferred over waiting.
  let selected: StoredCandidate | undefined;
  let sourceCandidate: SourceCandidate | undefined;
  let acquired: { localPath: string } | undefined;

  for (const c of viable) {
    const candidate = toSourceCandidate(sourceId, c);
    const result = await source.acquire(candidate, {
      playlistName,
      expectedSize: c.size,
    });

    if (result.status === "deferred") {
      log.debug(`Candidate deferred`, { sourceKey: candidate.sourceKey, reason: result.reason });
      continue;
    }

    selected = c;
    sourceCandidate = candidate;
    if (result.status === "acquired") acquired = result.file;

    if (result.status === "failed") {
      // The source could not start this acquisition at all — reject and
      // rotate to the next candidate / a fresh search.
      log.info(`Acquisition failed to start`, {
        sourceKey: candidate.sourceKey,
        reason: result.reason,
      });
      createNextAttemptJob(db, payload, viable.filter((v) => v !== c));
      completeJob(job.id, {
        trackId: payload.trackId,
        status: "acquire_failed",
        reason: result.reason,
      });
      return;
    }
    break;
  }

  if (!selected || !sourceCandidate) {
    log.info(`All candidates deferred by source, requeueing`, {
      trackId: payload.trackId,
      candidates: viable.length,
    });
    // Put the job back to queued with a delay — without runAfter the job is
    // re-claimed on the next 1s poll and spins until a slot frees up
    db.update(schema.jobs)
      .set({
        status: "queued",
        startedAt: null,
        runAfter: Date.now() + DEFER_DELAY_MS,
      })
      .where(eq(schema.jobs.id, job.id))
      .run();
    return; // Exit without calling completeJob — job is back in the queue
  }

  // Record download state. Reuse an existing non-done row for this
  // track+playlist instead of inserting a new one per attempt — retry
  // cycles used to accumulate failed/wishlisted duplicates (and stale
  // wishlisted rows kept re-searching already-downloaded tracks).
  const existingRows = db
    .select()
    .from(schema.downloads)
    .where(
      and(
        eq(schema.downloads.trackId, payload.trackId),
        samePlaylist(payload.playlistId),
        ne(schema.downloads.status, "done"),
      ),
    )
    .orderBy(desc(schema.downloads.createdAt))
    .all();

  // Converge: drop surplus duplicates beyond the newest
  for (const stale of existingRows.slice(1)) {
    db.delete(schema.downloads).where(eq(schema.downloads.id, stale.id)).run();
  }

  const downloadFields = {
    status: "downloading" as const,
    sourceId,
    sourceKey: sourceCandidate.sourceKey,
    sourceMeta: JSON.stringify(sourceCandidate.meta),
    // Persist the full viable list so the scanner / transfer-failed handler
    // can rotate to the next candidate without a re-search
    candidates: JSON.stringify(viable),
    startedAt: Date.now(),
    error: null,
    completedAt: null,
  };

  const downloadRow = existingRows[0]
    ? db
        .update(schema.downloads)
        .set(downloadFields)
        .where(eq(schema.downloads.id, existingRows[0].id))
        .returning()
        .get()
    : db
        .insert(schema.downloads)
        .values({
          trackId: payload.trackId,
          playlistId: payload.playlistId,
          ...downloadFields,
        })
        .returning()
        .get();

  if (acquired) {
    // File already on disk — validate immediately
    log.debug(`File already on disk, validating immediately`, {
      sourceKey: sourceCandidate.sourceKey,
      tempPath: acquired.localPath,
    });

    const downloadService = DownloadService.fromDb(
      db,
      config.soulseek,
      config.download,
      config.lexicon,
    );

    const track = {
      title: payload.title,
      artist: payload.artist,
      album: payload.album,
      durationMs: payload.durationMs,
    };

    const slskdFile = {
      filename: selected.filename,
      size: selected.size,
      username: selected.username,
      bitRate: selected.bitRate,
      sampleRate: undefined as number | undefined,
      bitDepth: undefined as number | undefined,
      length: undefined as number | undefined,
      code: "1",
    };

    const verdict = await downloadService.verifyDownload(
      acquired.localPath,
      track,
      payload.trackId,
      slskdFile,
    );
    if (verdict.valid) {
      const finalPath = downloadService.moveToPlaylistFolder(acquired.localPath, playlistName, track);

      db.update(schema.downloads)
        .set({
          status: "done",
          filePath: finalPath,
          completedAt: Date.now(),
          ...verdictColumns(verdict),
        })
        .where(eq(schema.downloads.id, downloadRow.id))
        .run();

      completeJob(job.id, {
        trackId: payload.trackId,
        filePath: finalPath,
        strategy: payload.strategy,
        immediate: true,
      });
      return;
    }

    // Validation failed — but we already recorded the rejection in verifyDownload.
    // Leave the download as "downloading" so the scanner can check for the next file,
    // or it will time out and auto-retry.
    log.debug(`File on disk failed validation, leaving for scanner`, {
      sourceKey: sourceCandidate.sourceKey,
    });
  }

  // Acquisition pending (or on-disk file failed validation) — leave status
  // as "downloading"; the SignalR hub / webhook / scanner will complete it.
  log.debug(`Acquisition initiated, scanner will handle completion`, {
    sourceKey: sourceCandidate.sourceKey,
    downloadId: downloadRow.id,
  });

  completeJob(job.id, {
    trackId: payload.trackId,
    downloadId: downloadRow.id,
    strategy: payload.strategy,
    status: "downloading",
  });
}
