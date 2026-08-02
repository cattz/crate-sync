import { eq, and, isNotNull } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job, Download } from "../../db/schema.js";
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
 * Give up on a download row that is never going to resolve on its own: mark
 * it failed, best-effort cancel the stale transfer in slskd, and rotate to
 * the next stored candidate (or a fresh search when none remain). Shared by
 * every give-up path — found-but-invalid, found-but-never-stabilized, and
 * not-found timeout/stuck-transfer (bg64) — so none of them can silently
 * loop on the same row forever again. Caller is responsible for recording a
 * rejection first when one isn't already implied (`verifyDownload` records
 * its own on failure).
 */
async function giveUpAndRotate(
  db: ReturnType<typeof getDb>,
  soulseek: SoulseekService,
  dl: Download,
  reason: string,
  extraColumns?: Record<string, unknown>,
): Promise<void> {
  db.update(schema.downloads)
    .set({ status: "failed", error: reason, completedAt: Date.now(), ...extraColumns })
    .where(eq(schema.downloads.id, dl.id))
    .run();

  // Best-effort: cancel the stale transfer in slskd so it stops consuming
  // the remote user's queue slots (no-op if it already finished).
  await soulseek.cancelDownload(dl.slskdUsername!, dl.slskdFilename!);

  if (!dl.playlistId) return;
  const track = db.select().from(schema.tracks).where(eq(schema.tracks.id, dl.trackId)).get();
  if (!track) return;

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

  log.info(`Auto-retry after giving up`, { trackId: dl.trackId, title: track.title, reason, via: created });
}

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
    completeJob(job.id, { scanned: 0, completed: 0, timedOut: 0, failedValidation: 0 });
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
  let failedValidation = 0;

  for (const dl of pending) {
    const username = dl.slskdUsername!;
    const filename = dl.slskdFilename!;
    const startedAt = dl.startedAt ?? dl.createdAt;
    const elapsed = now - startedAt;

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
        // A file mid-transfer legitimately needs another cycle to settle —
        // but if it NEVER stabilizes (interrupted transfer, stale partial
        // file) this branch had no escape hatch: the timeout check below
        // only runs when the file is NOT found, so a permanently-unstable
        // file looped here forever, re-logging every scan (bg64 addendum).
        if (elapsed > timeoutMs) {
          const reason = `File never stabilized after ${Math.round(elapsed / 60_000)}min`;
          log.info(`File found but never stabilized, giving up`, { filename, filePath, elapsedMs: elapsed });
          await downloadService.recordRejection(
            dl.trackId,
            buildFileKey(username, filename),
            reason,
            Date.now() + TRANSIENT_REJECTION_COOLDOWN_MS,
          );
          await giveUpAndRotate(db, soulseek, dl, reason);
          timedOut++;
        } else {
          log.info(`File found but still being written`, { filename, filePath });
        }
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
        // This exact (username, filename) transfer is done and on disk — it
        // will never become a different file, so there is nothing to wait
        // for. Previously this left the row as "downloading" and re-ran
        // validation (and re-logged this line) on every scan cycle forever:
        // since the file IS on disk, the row never reached the timeout/
        // stuck-transfer path below (bg64 — one file logged 2713 times
        // before this fix). verifyDownload already recorded the rejection
        // internally, so no explicit recordRejection call is needed here.
        const failReason = verdict.detail?.reason ?? "Downloaded file failed validation";
        log.info(`Downloaded file failed validation, giving up and rotating`, {
          filename,
          filePath,
          reason: failReason,
        });

        await giveUpAndRotate(db, soulseek, dl, failReason, verdictColumns(verdict));
        failedValidation++;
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

      // Cooldown-reject the file so the retry ranks a different source
      // instead of picking the same one forever.
      await downloadService.recordRejection(
        dl.trackId,
        buildFileKey(username, filename),
        failReason,
        Date.now() + TRANSIENT_REJECTION_COOLDOWN_MS,
      );

      await giveUpAndRotate(db, soulseek, dl, failReason);
      timedOut++;
    }
  }

  completeJob(job.id, { scanned: pending.length, completed, timedOut, failedValidation });
}
