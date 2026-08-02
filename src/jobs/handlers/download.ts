import { eq, and, ne, sql, desc } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import { DownloadService, verdictColumns } from "../../services/download-service.js";
import { SoulseekService } from "../../services/soulseek-service.js";
import {
  filterRejectedCandidates,
  createNextAttemptJob,
  type StoredCandidate,
} from "../candidate-rotation.js";
import { completeJob } from "../runner.js";
import { createLogger } from "../../utils/logger.js";

const MAX_PER_USER = 2;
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
  /** Ranked candidates for rotation. Older payloads carry only `file`. */
  candidates?: StoredCandidate[];
  file?: StoredCandidate;
  score?: number;
  strategy?: string;
}

/**
 * Fire-and-forget download handler.
 *
 * Picks the best viable candidate (skipping rejected files and users at the
 * per-user limit), initiates the slskd transfer, checks if the file already
 * exists on disk, and either completes immediately (file found + valid) or
 * records the download as "downloading" for the background scanner.
 */
export async function handleDownload(job: Job, config: Config): Promise<void> {
  const payload: DownloadPayload = JSON.parse(job.payload ?? "{}");
  const db = getDb();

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

  // Per-user concurrency limit — avoid "Too many files" rejection from remote
  // peers. With multiple candidates, prefer one from a user with a free slot
  // instead of deferring.
  const userAtLimit = (user: string): boolean => {
    const active = db
      .select({ count: sql<number>`count(*)` })
      .from(schema.downloads)
      .where(
        and(
          eq(schema.downloads.slskdUsername, user),
          eq(schema.downloads.status, "downloading"),
        ),
      )
      .get();
    return (active?.count ?? 0) >= MAX_PER_USER;
  };

  const selected = viable.find((c) => !userAtLimit(c.username));

  if (!selected) {
    log.info(`All candidate users at per-user limit (${MAX_PER_USER}), deferring`, {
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

  const { username, filename, size } = selected;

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
        eq(schema.downloads.playlistId, payload.playlistId),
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
    soulseekPath: filename,
    slskdUsername: username,
    slskdFilename: filename,
    sourceId: "soulseek",
    sourceKey: `${username}:${filename}`,
    sourceMeta: JSON.stringify({ username, filename, size, bitRate: selected.bitRate }),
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

  // Look up playlist name
  const playlist = await db.query.playlists.findFirst({
    where: eq(schema.playlists.id, payload.playlistId),
  });
  const playlistName = playlist?.name ?? "Unknown";

  const downloadService = DownloadService.fromDb(
    db,
    config.soulseek,
    config.download,
    config.lexicon,
  );

  const soulseek = new SoulseekService(config.soulseek);

  const track = {
    title: payload.title,
    artist: payload.artist,
    album: payload.album,
    durationMs: payload.durationMs,
  };

  const slskdFile = {
    filename,
    size,
    username,
    bitRate: selected.bitRate,
    sampleRate: undefined as number | undefined,
    bitDepth: undefined as number | undefined,
    length: undefined as number | undefined,
    code: "1",
  };

  // 1. Initiate the download via slskd API (fire-and-forget)
  // Use destination = playlist name folder so files are organized (slskd bg02)
  const sanitizedPlaylist = playlistName.replace(/[/:*?"<>|\\]/g, " ").replace(/\s+/g, " ").trim();
  const containerDest = `/app/downloads/${sanitizedPlaylist}`;

  try {
    await soulseek.download(username, filename, size, containerDest);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`Failed to initiate download, may already be queued`, { filename, error: message });
  }

  // 2. Check if file already exists on disk (constrained to this playlist's
  // folder and the expected transfer size)
  const tempPath = downloadService.findDownloadedFile(username, filename, {
    playlistName,
    expectedSize: size,
  });

  if (tempPath) {
    log.debug(`File already on disk, validating immediately`, { filename, tempPath });

    const verdict = await downloadService.verifyDownload(tempPath, track, payload.trackId, slskdFile);
    if (verdict.valid) {
      const finalPath = downloadService.moveToPlaylistFolder(tempPath, playlistName, track);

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
    log.debug(`File on disk failed validation, leaving for scanner`, { filename });
  }

  // 3. File not found or validation failed — leave status as "downloading"
  //    The background download scanner will pick it up.
  log.debug(`Download initiated, scanner will handle completion`, {
    filename,
    username,
    downloadId: downloadRow.id,
  });

  completeJob(job.id, {
    trackId: payload.trackId,
    downloadId: downloadRow.id,
    strategy: payload.strategy,
    status: "downloading",
  });
}
