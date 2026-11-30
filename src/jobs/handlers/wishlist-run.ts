import { eq, and, sql, lte } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import { completeJob, createJob } from "../runner.js";
import { createLogger } from "../../utils/logger.js";
import { LexiconService } from "../../services/lexicon-service.js";
import { reconcilePlaylistDownloads } from "../../services/match-health.js";
import {
  DEFAULT_UPGRADE_CONFIG,
  detectArrivals,
  markStandIns,
  moveArrivedMatches,
  scheduleUpgradeSearches,
} from "../../services/version-upgrade.js";

const log = createLogger("wishlist");

/**
 * Process the wishlist:
 * 1. Re-queue wishlisted downloads whose nextRetryAt has passed
 * 2. Optionally re-queue failed search/download jobs (manual trigger)
 * 3. Library-wide reconcile sweep (bg68): every "done" download whose track
 *    no longer has a live confirmed Lexicon match gets re-checked — same
 *    logic playlist Re-scan already runs on demand, just running here on
 *    the existing hourly cadence so drift doesn't silently accumulate
 *    between manual Re-scans.
 * 4. Version stand-ins (iva7): flag done downloads that are another version
 *    than the playlist asks, move the playlist match once the requested
 *    version is in Lexicon, and queue weekly version-strict searches.
 */
export async function handleWishlistRun(job: Job, config: Config): Promise<void> {
  const db = getDb();
  const now = Date.now();
  const maxRetries = config.wishlist?.maxRetries ?? 5;

  // 1. Find wishlisted downloads ready for retry
  const readyForRetry = db
    .select()
    .from(schema.downloads)
    .where(
      and(
        eq(schema.downloads.status, "wishlisted"),
        lte(schema.downloads.nextRetryAt, now),
      ),
    )
    .all();

  let searchesCreated = 0;
  let givenUp = 0;
  let alreadyDone = 0;
  let alreadyMatched = 0;

  for (const dl of readyForRetry) {
    // Skip (and clean up) wishlist entries whose track+playlist already has
    // a successful download — stale rows from the era when a successful
    // retry inserted a new row instead of updating the wishlisted one.
    // Without this guard they re-search and re-download tracks we own.
    const doneRow = db
      .select({ id: schema.downloads.id })
      .from(schema.downloads)
      .where(
        and(
          eq(schema.downloads.trackId, dl.trackId),
          dl.playlistId != null
            ? eq(schema.downloads.playlistId, dl.playlistId)
            : sql`${schema.downloads.playlistId} IS NULL`,
          eq(schema.downloads.status, "done"),
        ),
      )
      .limit(1)
      .get();

    if (doneRow) {
      db.delete(schema.downloads).where(eq(schema.downloads.id, dl.id)).run();
      alreadyDone++;
      continue;
    }

    // Skip (and clean up) entries whose track has since been CONFIRMED as
    // matching a Lexicon track — the library already has it; downloading
    // again just imports a duplicate. Rejected matches don't block
    // downloads (that's the "Reject & Download" flow).
    const confirmedMatch = db
      .select({ id: schema.matches.id })
      .from(schema.matches)
      .where(
        and(
          eq(schema.matches.sourceId, dl.trackId),
          eq(schema.matches.targetType, "lexicon"),
          eq(schema.matches.status, "confirmed"),
        ),
      )
      .limit(1)
      .get();

    if (confirmedMatch) {
      db.delete(schema.downloads).where(eq(schema.downloads.id, dl.id)).run();
      alreadyMatched++;
      continue;
    }

    const retries = (dl.wishlistRetries ?? 0) + 1;

    if (retries > maxRetries) {
      // Give up
      db.update(schema.downloads)
        .set({ status: "failed", error: `Gave up after ${retries} wishlist retries`, completedAt: now })
        .where(eq(schema.downloads.id, dl.id))
        .run();
      givenUp++;
      continue;
    }

    // Look up track info for the search job payload
    const track = db
      .select()
      .from(schema.tracks)
      .where(eq(schema.tracks.id, dl.trackId))
      .get();

    if (!track) {
      log.warn(`Wishlist track not found in DB`, { downloadId: dl.id, trackId: dl.trackId });
      continue;
    }

    // Create a new search job (skip if one is already queued/running for this track)
    const existingSearch = db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.type, "search"),
          sql`${schema.jobs.status} IN ('queued', 'running')`,
          sql`json_extract(${schema.jobs.payload}, '$.trackId') = ${dl.trackId}`,
        ),
      )
      .limit(1)
      .get();

    if (!existingSearch) {
      createJob({
        type: "search",
        status: "queued",
        priority: 2,
        payload: JSON.stringify({
          trackId: dl.trackId,
          playlistId: dl.playlistId,
          title: track.title,
          artist: track.artist,
          album: track.album,
          durationMs: track.durationMs,
          queryIndex: 0,
        }),
      });
    }

    // Update retry count and next retry time
    const retryIntervalMs = (config.wishlist?.retryIntervalHours ?? 24) * 3600_000;
    db.update(schema.downloads)
      .set({
        wishlistRetries: retries,
        nextRetryAt: now + retryIntervalMs,
      })
      .where(eq(schema.downloads.id, dl.id))
      .run();

    searchesCreated++;
    log.info(`Wishlist retry ${retries}/${maxRetries}`, {
      trackId: dl.trackId,
      title: track.title,
      artist: track.artist,
    });
  }

  // 2. Also re-queue any orphaned failed search jobs (manual cleanup)
  const failedJobs = db
    .select()
    .from(schema.jobs)
    .where(
      sql`${schema.jobs.status} = 'failed' AND ${schema.jobs.type} IN ('search', 'download')`,
    )
    .all();

  let requeued = 0;
  for (const failedJob of failedJobs) {
    db.update(schema.jobs)
      .set({ status: "queued", error: null })
      .where(eq(schema.jobs.id, failedJob.id))
      .run();
    requeued++;
  }

  // 3. Library-wide reconcile sweep (bg68) — best-effort, Lexicon being
  // unreachable just means the sweep runs again next hour.
  let reconciled = { requeued: 0, awaitingImport: 0 };
  let lexiconTracks: { id: string; filePath: string }[] | undefined;
  try {
    const lexicon = new LexiconService(config.lexicon);
    lexiconTracks = await lexicon.getTracks();
    const liveLexiconIds = new Set(lexiconTracks.map((t) => String(t.id)));
    reconciled = reconcilePlaylistDownloads(db, undefined, liveLexiconIds);
  } catch (err) {
    log.warn(`Library-wide reconcile sweep skipped`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 4. Version stand-ins (iva7). Moving matches needs Lexicon; the rest doesn't.
  const upgradeCfg = {
    intervalHours: config.wishlist?.upgradeIntervalHours ?? DEFAULT_UPGRADE_CONFIG.intervalHours,
    maxRetries: config.wishlist?.upgradeMaxRetries ?? DEFAULT_UPGRADE_CONFIG.maxRetries,
  };
  const standIns = await markStandIns(db, upgradeCfg);
  const arrived = detectArrivals(db);
  const matchesMoved = lexiconTracks ? moveArrivedMatches(db, lexiconTracks) : 0;
  const upgrades = scheduleUpgradeSearches(db, upgradeCfg);

  log.info(`Wishlist run complete`, {
    readyForRetry: readyForRetry.length,
    searchesCreated,
    givenUp,
    alreadyDone,
    alreadyMatched,
    failedRequeued: requeued,
    reconcileRequeued: reconciled.requeued,
    reconcileAwaitingImport: reconciled.awaitingImport,
    standIns,
    upgradeArrived: arrived,
    upgradeMatchesMoved: matchesMoved,
    upgradeSearches: upgrades.searches,
    upgradeGaveUp: upgrades.gaveUp,
  });
  completeJob(job.id, {
    wishlistProcessed: readyForRetry.length,
    searchesCreated,
    givenUp,
    alreadyDone,
    alreadyMatched,
    failedRequeued: requeued,
    reconcileRequeued: reconciled.requeued,
    reconcileAwaitingImport: reconciled.awaitingImport,
    standIns,
    upgradeArrived: arrived,
    upgradeMatchesMoved: matchesMoved,
    upgradeSearches: upgrades.searches,
    upgradeGaveUp: upgrades.gaveUp,
  });
}
