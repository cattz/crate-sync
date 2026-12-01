import { eq, and, ne, desc, sql, isNull } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import { verdictColumns } from "../../services/download-service.js";
import { AcquisitionService } from "../../services/acquisition-service.js";
import type { RankedCandidate } from "../../services/acquisition-service.js";
import type { TrackSource } from "../../sources/types.js";
import type { SoulseekCandidateMeta } from "../../sources/soulseek-source.js";
import { DrizzleRejectionRepository } from "../../db/repositories/index.js";
import { buildSources } from "../../sources/registry.js";
import { completeJob, failJob, createJob } from "../runner.js";
import { generateSearchQueries } from "../../search/query-builder.js";
import { createLogger } from "../../utils/logger.js";
import { isRequestedVersion } from "../../services/version-upgrade.js";

const log = createLogger("search-handler");

/** How many ranked candidates to hand to the download job for rotation. */
const MAX_CANDIDATES = 5;

/** Minimum match score for a candidate to be considered viable. */
const MIN_VIABLE_SCORE = 0.3;

/** How long to wait for an unavailable source that supports waiting (slskd reconnect). */
const AVAILABILITY_WAIT_MS = 60_000;

/**
 * Ends the error of a search job whose miss went to the wishlist. The
 * wishlist schedules the next search, so `wishlist_run` must not re-queue
 * such a job (rt1u).
 */
export const WISHLISTED_MISS = "Added to wishlist.";

/**
 * Find the (at most one) reusable downloads row for this track+playlist,
 * deleting any surplus duplicates beyond the newest along the way (bg67) —
 * mirrors `download.ts`'s converge pattern. Every insert site in this file
 * used to check for an existing row under its own narrower criteria (e.g.
 * only `status: "wishlisted"`), so a stale downloading/searching row from
 * an earlier attempt could survive alongside a brand new wishlisted/done
 * row for the same pair.
 *
 * Excludes `done` rows by default — reusing a completed download's row
 * would wrongly clobber it with retry bookkeeping from a fresh wishlist/
 * downloading attempt. Pass `includeDone: true` from a call site that is
 * itself about to (re-)record a `done` row, so a track whose local file
 * keeps getting "found" again (e.g. its Lexicon match never resolves to
 * confirmed) refreshes the one row instead of inserting a new `done` row
 * every time (bg75 — one track accumulated 14 rows over 2 playlists).
 */
/**
 * Rows of this playlist, or with no playlist when there is none. `eq` with
 * null never matches in SQL, so playlist-less rows (liked songs no longer in
 * any playlist) piled up one per search cycle.
 */
export function samePlaylist(playlistId: string | null | undefined) {
  return playlistId == null
    ? isNull(schema.downloads.playlistId)
    : eq(schema.downloads.playlistId, playlistId);
}

/**
 * True when the job names a playlist that has since been deleted or merged
 * away. Its downloads row can't be written (foreign key), so the job used to
 * fetch the file from Soulseek and then fail, once an hour (v5af).
 */
export function playlistGone(
  db: ReturnType<typeof getDb>,
  playlistId: string | null | undefined,
): boolean {
  if (playlistId == null) return false;
  return !db
    .select({ id: schema.playlists.id })
    .from(schema.playlists)
    .where(eq(schema.playlists.id, playlistId))
    .get();
}

export function findReusableDownloadRow(
  db: ReturnType<typeof getDb>,
  trackId: string,
  playlistId: string | null,
  opts: { includeDone?: boolean } = {},
): schema.Download | undefined {
  const pairMatch = and(eq(schema.downloads.trackId, trackId), samePlaylist(playlistId));

  // Version stand-ins (iva7) are never reused or converged away: they stay
  // next to the requested version once it arrives.
  const existingRows = db
    .select()
    .from(schema.downloads)
    .where(
      opts.includeDone
        ? and(pairMatch, sql`${schema.downloads.upgrade} IS NULL`)
        : and(pairMatch, ne(schema.downloads.status, "done")),
    )
    .orderBy(desc(schema.downloads.createdAt))
    .all();

  for (const stale of existingRows.slice(1)) {
    db.delete(schema.downloads).where(eq(schema.downloads.id, stale.id)).run();
  }

  return existingRows[0];
}

interface SearchPayload {
  trackId: string;
  playlistId: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  queryIndex: number;
  /**
   * Version-strict search for a stand-in download (iva7): only candidates
   * naming the requested version count, a confirmed Lexicon match (the
   * stand-in's) doesn't block, and a miss doesn't touch the wishlist.
   */
  upgradeOf?: string;
}

/** Name a candidate goes by, for version parsing: its file name. */
function candidateTitle(c: RankedCandidate["candidate"]): string {
  const meta = c.meta as { filename?: unknown } | undefined;
  const path = typeof meta?.filename === "string" ? meta.filename : c.localPath;
  return path ? (path.split(/[\\/]/).pop() ?? path).replace(/\.[a-z0-9]{2,4}$/i, "") : c.trackInfo.title;
}

/**
 * Run search across all configured sources in config.sources.priority order
 * — one loop, no per-source special cases. Synchronous sources (local
 * libraries) validate and place the file directly, skipping the download
 * job. Async sources (Soulseek) enqueue a download job carrying the top
 * candidates for rotation (bg51). The first source with a viable match wins.
 */
export async function handleSearch(job: Job, config: Config): Promise<void> {
  const payload: SearchPayload = JSON.parse(job.payload ?? "{}");

  const track = {
    title: payload.title,
    artist: payload.artist,
    album: payload.album,
    durationMs: payload.durationMs,
  };

  const strategies = generateSearchQueries(track);

  // Start from the strategy index stored in the payload
  const startIndex = payload.queryIndex ?? 0;

  if (startIndex >= strategies.length) {
    // All strategies exhausted
    failJob(job.id, `All ${strategies.length} search strategies exhausted`);
    return;
  }

  const db = getDb();

  if (playlistGone(db, payload.playlistId)) {
    log.info(`Search skipped: its playlist no longer exists`, { trackId: payload.trackId, playlistId: payload.playlistId });
    completeJob(job.id, { trackId: payload.trackId, status: "playlist_gone" });
    return;
  }

  // -------------------------------------------------------------------------
  // Phase 0: Skip tracks that already have a CONFIRMED Lexicon match — the
  // library has them; searching/downloading again only imports a duplicate.
  // The match may have been confirmed after this job was queued (review UI,
  // library growth). Rejected matches don't block ("Reject & Download").
  // -------------------------------------------------------------------------
  const confirmedMatch = payload.upgradeOf
    ? undefined
    : db
        .select({ id: schema.matches.id })
        .from(schema.matches)
        .where(
          and(
            eq(schema.matches.sourceId, payload.trackId),
            eq(schema.matches.targetType, "lexicon"),
            eq(schema.matches.status, "confirmed"),
          ),
        )
        .limit(1)
        .get();

  if (confirmedMatch) {
    // Clean up any active download rows for this track+playlist
    const cleaned = db
      .delete(schema.downloads)
      .where(
        and(
          eq(schema.downloads.trackId, payload.trackId),
          samePlaylist(payload.playlistId),
          sql`${schema.downloads.status} IN ('wishlisted','pending','searching')`,
        ),
      )
      .run();

    log.info(`Skipping search — track already has a confirmed Lexicon match`, {
      trackId: payload.trackId,
      title: payload.title,
      artist: payload.artist,
      rowsCleaned: cleaned.changes,
    });
    completeJob(job.id, {
      skipped: "already_matched",
      rowsCleaned: cleaned.changes,
    });
    return;
  }

  // -------------------------------------------------------------------------
  // Source priority loop
  // -------------------------------------------------------------------------
  const sources = buildSources(config, { includeSoulseek: true });
  const rejections = new DrizzleRejectionRepository(db);
  const acquisition = new AcquisitionService(
    sources,
    rejections,
    config.matching,
    config.download,
    config.lexicon,
  );

  const sourceNotes: string[] = [];
  let soulseekUnavailable = false;

  for (const source of sources) {
    let available = await source.isAvailable();
    if (!available && source.waitForAvailability) {
      log.info(`Source not available, waiting up to ${AVAILABILITY_WAIT_MS / 1000}s`, {
        sourceId: source.id,
      });
      available = await source.waitForAvailability(AVAILABILITY_WAIT_MS);
    }
    if (!available) {
      sourceNotes.push(`${source.id}: unavailable`);
      if (source.id === "soulseek") soulseekUnavailable = true;
      continue;
    }

    const result = await acquisition.searchSource(source, track, payload.trackId, {
      strategyIndex: startIndex,
    });
    const info = source.lastSearchInfo;

    const viable =
      result?.candidates.filter(
        (r) =>
          r.score >= MIN_VIABLE_SCORE &&
          (!payload.upgradeOf || isRequestedVersion(payload.title, candidateTitle(r.candidate))),
      ) ?? [];
    if (viable.length === 0) {
      const strategies = info?.strategyLog?.map((s) => s.label).join(", ");
      sourceNotes.push(
        `${source.id}: ${result?.diagnostics ?? info?.diagnostics ?? "no viable candidates"}` +
          (strategies ? ` (strategies tried: ${strategies})` : ""),
      );
      continue;
    }

    if (source.synchronous) {
      const handled = await placeSyncMatch(db, acquisition, viable[0], payload, track, job, info);
      if (handled) return;
      sourceNotes.push(`${source.id}: match failed validation`);
      continue;
    }

    // Async source — hand the top candidates to a download job so a
    // failed/timed-out attempt rotates to the next source without a
    // full re-search (bg51).
    enqueueDownloadJob(job, payload, viable.slice(0, MAX_CANDIDATES), info?.strategy);
    completeJob(job.id, {
      source: source.id,
      strategy: info?.strategy,
      strategyLog: info?.strategyLog,
      candidates: result!.candidates.length,
      bestScore: viable[0].score,
    });
    return;
  }

  // -------------------------------------------------------------------------
  // Nothing viable from any source
  // -------------------------------------------------------------------------

  // A network-source outage is not evidence the track is unfindable — fail
  // the job for a plain retry without consuming a wishlist attempt.
  if (soulseekUnavailable) {
    failJob(job.id, "slskd not connected to Soulseek network (timed out after 60s)");
    return;
  }

  const diagnostics = sourceNotes.length > 0 ? sourceNotes.join("; ") : "no sources configured";

  // A stand-in's strict search just waits for its next weekly turn.
  if (payload.upgradeOf) {
    completeJob(job.id, { upgradeOf: payload.upgradeOf, found: false, diagnostics });
    return;
  }

  addToWishlist(db, payload, diagnostics, config);

  failJob(job.id, `No viable results: ${diagnostics}. ${WISHLISTED_MISS}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Validate and place a synchronous (on-disk) match, recording the download
 * row as done. Returns false when validation/placement fails so the caller
 * can fall through to the next source.
 */
async function placeSyncMatch(
  db: ReturnType<typeof getDb>,
  acquisition: AcquisitionService,
  best: RankedCandidate,
  payload: SearchPayload,
  track: { title: string; artist: string; album?: string; durationMs?: number },
  job: Job,
  info: TrackSource["lastSearchInfo"],
): Promise<boolean> {
  if (!best.candidate.localPath) return false;

  log.info(`Local source match`, {
    sourceId: best.candidate.sourceId,
    score: best.score,
    localPath: best.candidate.localPath,
  });

  // Look up playlist name
  const playlist = await db.query.playlists.findFirst({
    where: eq(schema.playlists.id, payload.playlistId),
  });
  const playlistName = playlist?.name ?? "Unknown";

  const placed = await acquisition.validateAndPlace(
    best.candidate,
    track,
    payload.trackId,
    playlistName,
  );

  if (!placed) {
    log.info(`Local match failed validation, trying next source`, {
      sourceId: best.candidate.sourceId,
    });
    return false;
  }

  // Record download as done (skip download job entirely) — reuse any
  // existing row for this track+playlist, INCLUDING an already-done one
  // (bg75), so re-placing the same file refreshes it instead of inserting
  // a fresh duplicate every time the track gets searched again.
  const doneFields = {
    status: "done" as const,
    origin: "not_found" as const,
    filePath: placed.finalPath,
    sourceId: placed.sourceId,
    sourceKey: placed.sourceKey,
    sourceMeta: JSON.stringify(best.candidate.meta),
    startedAt: Date.now(),
    completedAt: Date.now(),
    ...verdictColumns(placed.verdict),
  };
  // A version upgrade gets its own row: the stand-in's stays (iva7).
  const reusable = payload.upgradeOf
    ? undefined
    : findReusableDownloadRow(db, payload.trackId, payload.playlistId, { includeDone: true });
  if (reusable) {
    db.update(schema.downloads)
      .set(doneFields)
      .where(eq(schema.downloads.id, reusable.id))
      .run();
  } else {
    db.insert(schema.downloads)
      .values({ trackId: payload.trackId, playlistId: payload.playlistId, ...doneFields })
      .run();
  }

  completeJob(job.id, {
    source: placed.sourceId,
    localMatch: true,
    filePath: placed.finalPath,
    score: best.score,
    diagnostics: info?.diagnostics,
  });
  return true;
}

/** Create the download job that acquires the best async-source candidate. */
function enqueueDownloadJob(
  job: Job,
  payload: SearchPayload,
  viable: RankedCandidate[],
  strategy: string | undefined,
): void {
  const candidates = viable.map((r) => {
    const meta = r.candidate.meta as unknown as SoulseekCandidateMeta;
    return {
      filename: meta.filename,
      size: meta.size,
      username: meta.username,
      bitRate: meta.bitRate,
    };
  });

  createJob({
    type: "download",
    status: "queued",
    priority: 4,
    payload: JSON.stringify({
      trackId: payload.trackId,
      playlistId: payload.playlistId,
      title: payload.title,
      artist: payload.artist,
      album: payload.album,
      durationMs: payload.durationMs,
      candidates,
      file: candidates[0],
      score: viable[0].score,
      strategy,
      ...(payload.upgradeOf && { upgradeOf: payload.upgradeOf }),
    }),
    parentJobId: job.id,
  });
}

/** Wishlist bookkeeping when no source produced a viable candidate. */
function addToWishlist(
  db: ReturnType<typeof getDb>,
  payload: SearchPayload,
  diagnostics: string,
  config: Config,
): void {
  const retryIntervalMs = (config.wishlist?.retryIntervalHours ?? 24) * 3600_000;
  const maxRetries = config.wishlist?.maxRetries ?? 5;

  // Find or create a wishlist download entry for this track+playlist —
  // reuse ANY existing non-done row (bg67), not just an already-wishlisted
  // one, so a stale downloading/searching row from an earlier attempt
  // doesn't survive alongside a brand new wishlisted duplicate.
  const existing = findReusableDownloadRow(db, payload.trackId, payload.playlistId);

  if (existing) {
    // Increment retry count
    const retries = (existing.wishlistRetries ?? 0) + 1;
    if (retries >= maxRetries) {
      // Give up — mark as permanently failed
      db.update(schema.downloads)
        .set({ status: "failed", error: `Gave up after ${retries} wishlist retries`, completedAt: Date.now() })
        .where(eq(schema.downloads.id, existing.id))
        .run();
      log.info(`Wishlist gave up on track after ${retries} retries`, { trackId: payload.trackId, title: payload.title });
    } else {
      db.update(schema.downloads)
        .set({
          status: "wishlisted",
          error: `No viable results: ${diagnostics}`,
          wishlistRetries: retries,
          nextRetryAt: Date.now() + retryIntervalMs,
        })
        .where(eq(schema.downloads.id, existing.id))
        .run();
      log.info(`Wishlist retry ${retries}/${maxRetries} scheduled`, { trackId: payload.trackId, title: payload.title });
    }
  } else {
    // Create new wishlist entry
    db.insert(schema.downloads).values({
      trackId: payload.trackId,
      playlistId: payload.playlistId,
      status: "wishlisted",
      origin: "not_found",
      error: `No viable results: ${diagnostics}`,
      wishlistRetries: 0,
      nextRetryAt: Date.now() + retryIntervalMs,
      createdAt: Date.now(),
    }).run();
    log.info(`Added to wishlist`, { trackId: payload.trackId, title: payload.title, artist: payload.artist });
  }
}
