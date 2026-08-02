import { eq, and, isNotNull } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job, Download } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import {
  DownloadService,
  verdictColumns,
  TRANSIENT_REJECTION_COOLDOWN_MS,
} from "../../services/download-service.js";
import type { TrackSource, SourceCandidate } from "../../sources/types.js";
import { getSourceById, candidateFromDownloadRow, parseSourceMeta } from "../../sources/registry.js";
import { completeJob } from "../runner.js";
import { createNextAttemptJob, parseCandidates } from "../candidate-rotation.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("download-scan");

/**
 * Give up on a download row that is never going to resolve on its own: mark
 * it failed, best-effort cancel the stale acquisition at the source, and
 * rotate to the next stored candidate (or a fresh search when none remain).
 * Shared by every give-up path — found-but-invalid, found-but-never-
 * stabilized, and not-found timeout/stuck-transfer (bg64) — so none of them
 * can silently loop on the same row forever again. Caller is responsible
 * for recording a rejection first when one isn't already implied
 * (`verifyDownload` records its own on failure).
 */
async function giveUpAndRotate(
  db: ReturnType<typeof getDb>,
  source: TrackSource | undefined,
  candidate: SourceCandidate | null,
  dl: Download,
  reason: string,
  extraColumns?: Record<string, unknown>,
): Promise<void> {
  db.update(schema.downloads)
    .set({ status: "failed", error: reason, completedAt: Date.now(), ...extraColumns })
    .where(eq(schema.downloads.id, dl.id))
    .run();

  // Best-effort: cancel the stale acquisition so it stops consuming remote
  // queue slots (no-op if it already finished).
  if (source?.cancelAcquisition && candidate) {
    await source.cancelAcquisition(candidate);
  }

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
 * Periodic scanner for pending acquisitions.
 *
 * Queries downloads with status="downloading", reconstructs each row's
 * SourceCandidate, and asks the owning source where the acquisition stands
 * (checkAcquisition): ready files are validated and moved; stuck or
 * timed-out acquisitions are failed and rotated to the next candidate.
 */
export async function handleDownloadScan(job: Job, config: Config): Promise<void> {
  const db = getDb();

  // Find all downloads that are in "downloading" state with source tracking
  const pending = db
    .select()
    .from(schema.downloads)
    .where(
      and(
        eq(schema.downloads.status, "downloading"),
        isNotNull(schema.downloads.sourceKey),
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

  const defaultTimeoutMs = config.soulseek.downloadTimeoutMs;
  const now = Date.now();
  let completed = 0;
  let timedOut = 0;
  let failedValidation = 0;

  // Sources are stateless per scan — build each once
  const sourceCache = new Map<string, TrackSource | undefined>();
  const resolveSource = (sourceId: string): TrackSource | undefined => {
    if (!sourceCache.has(sourceId)) {
      sourceCache.set(sourceId, getSourceById(config, sourceId));
    }
    return sourceCache.get(sourceId);
  };

  for (const dl of pending) {
    const candidate = candidateFromDownloadRow(dl);
    const source = candidate ? resolveSource(candidate.sourceId) : undefined;

    if (!candidate || !source?.checkAcquisition) {
      // Pre-source-tracking row or a sync source (which never leaves rows
      // in "downloading") — nothing we can poll; let it time out below.
      const startedAt = dl.startedAt ?? dl.createdAt;
      if (now - startedAt > defaultTimeoutMs) {
        await giveUpAndRotate(db, source, candidate, dl, "Untrackable download timed out");
        timedOut++;
      }
      continue;
    }

    const startedAt = dl.startedAt ?? dl.createdAt;
    const elapsed = now - startedAt;
    const timeoutMs = source.acquireTimeoutMs ?? defaultTimeoutMs;

    // Look up playlist name first — it constrains the file search to this
    // playlist's folder so a same-named file from another download can't be
    // claimed for the wrong track
    const playlist = dl.playlistId
      ? db.query.playlists.findFirst({
          where: eq(schema.playlists.id, dl.playlistId),
        })
      : undefined;
    const playlistName = (await playlist)?.name ?? "Unknown";

    const check = await source.checkAcquisition(candidate, {
      playlistName,
      elapsedMs: elapsed,
    });

    if (check.state === "unstable") {
      // A file mid-transfer legitimately needs another cycle to settle —
      // but if it NEVER stabilizes (interrupted transfer, stale partial
      // file) there must be an escape hatch: a permanently-unstable file
      // used to loop here forever, re-logging every scan (bg64 addendum).
      if (elapsed > timeoutMs) {
        const reason = `File never stabilized after ${Math.round(elapsed / 60_000)}min`;
        log.info(`File found but never stabilized, giving up`, {
          sourceKey: candidate.sourceKey,
          filePath: check.localPath,
          elapsedMs: elapsed,
        });
        await downloadService.recordRejection(
          dl.trackId,
          candidate.sourceKey,
          reason,
          Date.now() + TRANSIENT_REJECTION_COOLDOWN_MS,
        );
        await giveUpAndRotate(db, source, candidate, dl, reason);
        timedOut++;
      } else {
        log.info(`File found but still being written`, {
          sourceKey: candidate.sourceKey,
          filePath: check.localPath,
        });
      }
      continue;
    }

    if (check.state === "ready") {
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

      const meta = parseSourceMeta(dl);
      const slskdFile = {
        filename: String(meta.filename ?? candidate.sourceKey),
        size: 0,
        username: String(meta.username ?? "unknown"),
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
      const verdict = await downloadService.verifyDownload(check.localPath, trackInfo, dl.trackId, slskdFile);
      if (!verdict.valid) {
        // This exact acquisition is done and on disk — it will never become
        // a different file, so there is nothing to wait for. Previously this
        // left the row as "downloading" and re-ran validation (and re-logged
        // this line) on every scan cycle forever (bg64 — one file logged
        // 2713 times before this fix). verifyDownload already recorded the
        // rejection internally, so no explicit recordRejection call is
        // needed here.
        const failReason = verdict.detail?.reason ?? "Downloaded file failed validation";
        log.info(`Downloaded file failed validation, giving up and rotating`, {
          sourceKey: candidate.sourceKey,
          filePath: check.localPath,
          reason: failReason,
        });

        await giveUpAndRotate(db, source, candidate, dl, failReason, verdictColumns(verdict));
        failedValidation++;
        continue;
      }

      // Move to playlist folder
      const finalPath = downloadService.moveToPlaylistFolder(check.localPath, playlistName, trackInfo);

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
        sourceKey: candidate.sourceKey,
        finalPath,
      });

      completed++;
      continue;
    }

    // Not on disk: stuck acquisitions rotate now; in-progress ones only
    // after the overall timeout.
    let failReason: string | null = null;

    if (elapsed > timeoutMs) {
      failReason = `Download timed out after ${Math.round(elapsed / 60_000)}min`;
    } else if (check.state === "stuck") {
      failReason = check.reason;
    }

    if (failReason) {
      log.info(`Giving up on acquisition`, {
        downloadId: dl.id,
        trackId: dl.trackId,
        sourceKey: candidate.sourceKey,
        elapsedMs: elapsed,
        reason: failReason,
      });

      // Cooldown-reject the file so the retry ranks a different source
      // instead of picking the same one forever.
      await downloadService.recordRejection(
        dl.trackId,
        candidate.sourceKey,
        failReason,
        Date.now() + TRANSIENT_REJECTION_COOLDOWN_MS,
      );

      await giveUpAndRotate(db, source, candidate, dl, failReason);
      timedOut++;
    }
  }

  completeJob(job.id, { scanned: pending.length, completed, timedOut, failedValidation });
}
