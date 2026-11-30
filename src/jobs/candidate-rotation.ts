import { getDb } from "../db/client.js";
import { DrizzleRejectionRepository } from "../db/repositories/index.js";
import { buildFileKey } from "../services/download-service.js";
import { createJob } from "./runner.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("candidate-rotation");

/** Slim candidate persisted in the downloads row / job payload. */
export interface StoredCandidate {
  filename: string;
  size: number;
  username: string;
  bitRate?: number;
}

export interface TrackPayloadInfo {
  trackId: string;
  playlistId: string;
  title: string;
  artist: string;
  album?: string | null;
  durationMs?: number | null;
  /** Version-strict search for a stand-in (iva7); carried through rotation. */
  upgradeOf?: string;
}

/** Parse the downloads.candidates JSON column (null/invalid → []). */
export function parseCandidates(json: string | null | undefined): StoredCandidate[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Filter a candidate list against rejection memory (permanent rejections
 * and unexpired cooldowns) for the given track.
 */
export function filterRejectedCandidates(
  db: ReturnType<typeof getDb>,
  trackId: string,
  candidates: StoredCandidate[],
): StoredCandidate[] {
  const rejected = new DrizzleRejectionRepository(db).findFileKeysByTrackAndContext(
    trackId,
    "source_acquisition",
  );
  return candidates.filter((c) => !rejected.has(buildFileKey(c.username, c.filename)));
}

/**
 * After a failed/timed-out attempt: create a download job for the next
 * untried candidate, or fall back to a search job when none remain.
 * The failed file must already be rejection-recorded so it is excluded here.
 * Returns which job type was created.
 */
export function createNextAttemptJob(
  db: ReturnType<typeof getDb>,
  track: TrackPayloadInfo,
  candidates: StoredCandidate[],
): "download" | "search" {
  const remaining = filterRejectedCandidates(db, track.trackId, candidates);

  if (remaining.length > 0) {
    log.info(`Rotating to next candidate (no re-search needed)`, {
      trackId: track.trackId,
      title: track.title,
      remaining: remaining.length,
      nextUsername: remaining[0].username,
    });
    createJob({
      type: "download",
      status: "queued",
      priority: 4,
      payload: JSON.stringify({
        trackId: track.trackId,
        playlistId: track.playlistId,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
        candidates: remaining,
        file: remaining[0],
        ...(track.upgradeOf && { upgradeOf: track.upgradeOf }),
      }),
    });
    return "download";
  }

  log.info(`All candidates exhausted, falling back to re-search`, {
    trackId: track.trackId,
    title: track.title,
  });
  createJob({
    type: "search",
    status: "queued",
    priority: 3,
    payload: JSON.stringify({
      trackId: track.trackId,
      playlistId: track.playlistId,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: track.durationMs,
      queryIndex: 0,
      ...(track.upgradeOf && { upgradeOf: track.upgradeOf }),
    }),
  });
  return "search";
}
