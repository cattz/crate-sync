import { eq, and, isNotNull } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import {
  DownloadService,
  buildFileKey,
  verdictColumns,
  TRANSIENT_REJECTION_COOLDOWN_MS,
} from "../../services/download-service.js";
import { SoulseekService } from "../../services/soulseek-service.js";
import { completeJob } from "../runner.js";
import { createNextAttemptJob, parseCandidates } from "../candidate-rotation.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("download-scan");

/**
 * Periodic filesystem scanner for pending downloads.
 *
 * Queries downloads with status="downloading" and slskdUsername/slskdFilename set,
 * then checks the filesystem for each. If the file is found and stable, validates
 * and moves it. If the download has timed out, marks it failed and creates a new
 * search job for auto-retry.
 */
export async function handleDownloadScan(job: Job, config: Config): Promise<void> {
  const db = getDb();

  // Find all downloads that are in "downloading" state with slskd file info
  const pending = db
    .select()
    .from(schema.downloads)
    .where(
      and(
        eq(schema.downloads.status, "downloading"),
        isNotNull(schema.downloads.slskdUsername),
        isNotNull(schema.downloads.slskdFilename),
      ),
    )
    .all();

  if (pending.length === 0) {
    completeJob(job.id, { scanned: 0, completed: 0, timedOut: 0 });
    return;
  }

  log.info(`Scanning ${pending.length} pending downloads`);

  const downloadService = DownloadService.fromDb(
    db,
    config.soulseek,
    config.download,
    config.lexicon,
  );
  const soulseek = new SoulseekService(config.soulseek);

  const timeoutMs = config.soulseek.downloadTimeoutMs;
  const remoteQueueTimeoutMs = config.soulseek.remoteQueueTimeoutMs ?? 300_000;
  const now = Date.now();
  let completed = 0;
  let timedOut = 0;

  for (const dl of pending) {
    const username = dl.slskdUsername!;
    const filename = dl.slskdFilename!;

    // Look up playlist name first — it constrains the file search to this
    // playlist's folder so a same-named file from another download can't be
    // claimed for the wrong track
    const playlist = dl.playlistId
      ? db.query.playlists.findFirst({
          where: eq(schema.playlists.id, dl.playlistId),
        })
      : undefined;
    const playlistName = (await playlist)?.name ?? "Unknown";

    // Check if file exists on disk
    const filePath = downloadService.findDownloadedFile(username, filename, {
      playlistName,
    });

    if (filePath) {
      // File found — check if it's stable (not still being written)
      const stable = await downloadService.checkFileStable(filePath);
      if (!stable) {
        log.info(`File found but still being written`, { filename, filePath });
        continue;
      }

      // Look up the track for validation
      const track = db
        .select()
        .from(schema.tracks)
        .where(eq(schema.tracks.id, dl.trackId))
        .get();

      if (!track) {
        log.warn(`Track not found for download`, { downloadId: dl.id, trackId: dl.trackId });
        continue;
      }

      const slskdFile = {
        filename,
        size: 0,
        username,
        bitRate: undefined as number | undefined,
        sampleRate: undefined as number | undefined,
        bitDepth: undefined as number | undefined,
        length: undefined as number | undefined,
        code: "1",
      };

      const trackInfo = {
        title: track.title,
        artist: track.artist,
        album: track.album ?? undefined,
        durationMs: track.durationMs,
      };

      // Validate
      const verdict = await downloadService.verifyDownload(filePath, trackInfo, dl.trackId, slskdFile);
      if (!verdict.valid) {
        log.info(`Downloaded file failed validation`, { filename, filePath });
        // Leave as downloading — might get a different file, or will time out
        continue;
      }

      // Move to playlist folder
      const finalPath = downloadService.moveToPlaylistFolder(filePath, playlistName, trackInfo);

      db.update(schema.downloads)
        .set({
          status: "done",
          filePath: finalPath,
          completedAt: Date.now(),
          ...verdictColumns(verdict),
        })
        .where(eq(schema.downloads.id, dl.id))
        .run();

      log.info(`Download completed via scanner`, {
        trackId: dl.trackId,
        filename,
        finalPath,
      });

      completed++;
      continue;
    }

    // File not found — check for timeout or a stuck (non-progressing) transfer
    const startedAt = dl.startedAt ?? dl.createdAt;
    const elapsed = now - startedAt;

    let failReason: string | null = null;

    if (elapsed > timeoutMs) {
      failReason = `Download timed out after ${Math.round(elapsed / 60_000)}min`;
    } else if (elapsed > remoteQueueTimeoutMs) {
      // Past the queue grace period: ask slskd whether the transfer is
      // actually moving. A transfer still remotely queued (or errored with a
      // missed FAILED event, or vanished) after this long is better rotated
      // now than after the full 30min timeout.
      const transfer = await soulseek.getTransfer(username, filename);
      const state = (transfer?.state ?? "").toLowerCase();
      const stuck =
        !transfer ||
        ((transfer.bytesTransferred ?? 0) === 0 &&
          (state.includes("queued") ||
            state.includes("errored") ||
            state.includes("cancelled") ||
            state.includes("rejected")));

      if (stuck) {
        failReason = transfer
          ? `Stuck in "${transfer.state}" for ${Math.round(elapsed / 60_000)}min without progress`
          : `Transfer missing from slskd after ${Math.round(elapsed / 60_000)}min`;
      }
    }

    if (failReason) {
      log.info(`Giving up on transfer`, {
        downloadId: dl.id,
        trackId: dl.trackId,
        filename,
        elapsedMs: elapsed,
        reason: failReason,
      });

      db.update(schema.downloads)
        .set({
          status: "failed",
          error: failReason,
          completedAt: Date.now(),
        })
        .where(eq(schema.downloads.id, dl.id))
        .run();

      // Cooldown-reject the file so the retry ranks a different source
      // instead of picking the same one forever.
      await downloadService.recordRejection(
        dl.trackId,
        buildFileKey(username, filename),
        failReason,
        Date.now() + TRANSIENT_REJECTION_COOLDOWN_MS,
      );

      // Best-effort: cancel the stale transfer in slskd so it stops
      // consuming the remote user's queue slots.
      await soulseek.cancelDownload(username, filename);

      // Auto-retry: rotate to the next stored candidate, or re-search when
      // none remain (the just-rejected file is excluded by its cooldown)
      const track = db
        .select()
        .from(schema.tracks)
        .where(eq(schema.tracks.id, dl.trackId))
        .get();

      if (track && dl.playlistId) {
        const created = createNextAttemptJob(
          db,
          {
            trackId: dl.trackId,
            playlistId: dl.playlistId,
            title: track.title,
            artist: track.artist,
            album: track.album,
            durationMs: track.durationMs,
          },
          parseCandidates(dl.candidates),
        );

        log.info(`Auto-retry after failed transfer`, {
          trackId: dl.trackId,
          title: track.title,
          via: created,
        });
      }

      timedOut++;
    }
  }

  completeJob(job.id, { scanned: pending.length, completed, timedOut });
}
