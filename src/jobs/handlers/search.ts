import { eq, and, ne, desc, sql } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import { DownloadService, verdictColumns } from "../../services/download-service.js";
import { AcquisitionService } from "../../services/acquisition-service.js";
import { SoulseekService } from "../../services/soulseek-service.js";
import { DrizzleRejectionRepository } from "../../db/repositories/index.js";
import { buildSources } from "../../sources/registry.js";
import { completeJob, failJob, createJob } from "../runner.js";
import { generateSearchQueries } from "../../search/query-builder.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("search-handler");

/** How many ranked candidates to hand to the download job for rotation. */
const MAX_CANDIDATES = 5;

/**
 * Find the (at most one) reusable non-done downloads row for this
 * track+playlist, deleting any surplus duplicates beyond the newest along
 * the way (bg67) — mirrors `download.ts`'s converge pattern. Every insert
 * site in this file used to check for an existing row under its own
 * narrower criteria (e.g. only `status: "wishlisted"`), so a stale
 * downloading/searching row from an earlier attempt could survive
 * alongside a brand new wishlisted/done row for the same pair.
 */
export function findReusableDownloadRow(
  db: ReturnType<typeof getDb>,
  trackId: string,
  playlistId: string,
): schema.Download | undefined {
  const existingRows = db
    .select()
    .from(schema.downloads)
    .where(
      and(
        eq(schema.downloads.trackId, trackId),
        eq(schema.downloads.playlistId, playlistId),
        ne(schema.downloads.status, "done"),
      ),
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
}

/**
 * Run search across all configured sources. Local sources are tried first via
 * AcquisitionService; if a local match is found the file is validated and placed
 * directly (skipping the download job). Soulseek is used as a fallback.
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

  // -------------------------------------------------------------------------
  // Phase 0: Skip tracks that already have a CONFIRMED Lexicon match — the
  // library has them; searching/downloading again only imports a duplicate.
  // The match may have been confirmed after this job was queued (review UI,
  // library growth). Rejected matches don't block ("Reject & Download").
  // -------------------------------------------------------------------------
  const confirmedMatch = db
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
          eq(schema.downloads.playlistId, payload.playlistId),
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
  // Phase 1: Try local sources via AcquisitionService
  // -------------------------------------------------------------------------
  const localSources = buildSources(config);

  if (localSources.length > 0) {
    const rejections = new DrizzleRejectionRepository(db);
    const acquisitionService = new AcquisitionService(
      localSources,
      rejections,
      config.matching,
      config.download,
      config.lexicon,
    );

    const localResult = await acquisitionService.searchAllSources(track, payload.trackId);

    if (localResult && localResult.candidates.length > 0) {
      const best = localResult.candidates[0];

      if (best.score >= 0.3 && best.candidate.localPath) {
        // Local match found — validate and place directly
        log.info(`Local source match`, {
          sourceId: localResult.sourceId,
          score: best.score,
          localPath: best.candidate.localPath,
        });

        // Look up playlist name
        const playlist = await db.query.playlists.findFirst({
          where: eq(schema.playlists.id, payload.playlistId),
        });
        const playlistName = playlist?.name ?? "Unknown";

        const placed = await acquisitionService.validateAndPlace(
          best.candidate,
          track,
          payload.trackId,
          playlistName,
        );

        if (placed) {
          // Record download as done (skip download job entirely) — reuse
          // any existing non-done row for this track+playlist (bg67)
          const doneFields = {
            status: "done" as const,
            origin: "not_found" as const,
            filePath: placed.finalPath,
            sourceId: placed.sourceId,
            sourceKey: placed.sourceKey,
            startedAt: Date.now(),
            completedAt: Date.now(),
            ...verdictColumns(placed.verdict),
          };
          const reusable = findReusableDownloadRow(db, payload.trackId, payload.playlistId);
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
            diagnostics: localResult.diagnostics,
          });
          return;
        }

        // Validation failed — fall through to Soulseek
        log.info(`Local match failed validation, falling through to Soulseek`, {
          sourceId: localResult.sourceId,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 2: Soulseek search (existing behavior)
  // -------------------------------------------------------------------------

  // Wait for slskd to be connected before searching
  const soulseek = new SoulseekService(config.soulseek);
  if (!(await soulseek.isConnected())) {
    log.info("slskd not connected, waiting up to 60s...");
    const connected = await soulseek.waitForConnection(60_000);
    if (!connected) {
      failJob(job.id, "slskd not connected to Soulseek network (timed out after 60s)");
      return;
    }
  }

  const downloadService = DownloadService.fromDb(
    db,
    config.soulseek,
    config.download,
    config.lexicon,
  );

  // Try strategies starting from queryIndex
  const { ranked, diagnostics, strategy, strategyLog } = await downloadService.searchAndRank(
    track,
    payload.trackId,
    startIndex,
  );

  if (ranked.length > 0 && ranked[0].score >= 0.3) {
    // Found results — pass the top candidates to the download job so a
    // failed/timed-out attempt rotates to the next source without a
    // full re-search.
    const best = ranked[0];
    const candidates = ranked
      .filter((r) => r.score >= 0.3)
      .slice(0, MAX_CANDIDATES)
      .map((r) => ({
        filename: r.file.filename,
        size: r.file.size,
        username: r.file.username,
        bitRate: r.file.bitRate,
      }));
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
        score: best.score,
        strategy,
      }),
      parentJobId: job.id,
    });

    completeJob(job.id, {
      strategy,
      strategyLog,
      candidates: ranked.length,
      bestScore: ranked[0].score,
    });
  } else {
    // No viable results — add to wishlist for periodic retry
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

    failJob(
      job.id,
      `No viable results: ${diagnostics}. Strategies tried: ${strategyLog.map((s) => s.label).join(", ")}. Added to wishlist.`,
    );
  }
}
