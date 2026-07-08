import { eq, and, sql } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import { SyncPipeline } from "../../services/sync-pipeline.js";
import { LexiconService } from "../../services/lexicon-service.js";
import { cleanupSupersededPendingMatches } from "../../services/match-health.js";
import { completeJob, createJob } from "../runner.js";

interface LexiconMatchPayload {
  playlistId: string;
  playlistName?: string;
}

/**
 * Run matchPlaylist() and create search jobs for not-found tracks.
 * Confirmed tracks are tagged immediately by the sync pipeline.
 * Pending matches are parked for async review.
 */
export async function handleLexiconMatch(job: Job, config: Config): Promise<void> {
  const payload: LexiconMatchPayload = JSON.parse(job.payload ?? "{}");
  const pipeline = SyncPipeline.fromConfig(config);

  // Resolve playlist name (prefer payload, fall back to DB lookup)
  let playlistName = payload.playlistName;
  if (!playlistName) {
    const db = getDb();
    const playlist = await db.query.playlists.findFirst({
      where: eq(schema.playlists.id, payload.playlistId),
    });
    playlistName = playlist?.name;
  }

  const result = await pipeline.matchPlaylist(payload.playlistId);

  // Create search jobs for tracks not found in Lexicon (skip if already queued/running)
  const db = getDb();

  // Re-matching is where superseded phantoms are born: a match flipped to
  // pending because its Lexicon target vanished has just been re-confirmed
  // against the surviving copy — drop the stale pending row so it doesn't
  // sit in Review as an unreviewable 100% item. Best-effort.
  try {
    const lexicon = new LexiconService(config.lexicon);
    const liveIds = new Set((await lexicon.getTracks()).map((t) => String(t.id)));
    cleanupSupersededPendingMatches(db, liveIds);
  } catch {
    // Lexicon unreachable — cleanup runs again on the next match/revalidate
  }
  for (const item of result.notFound) {
    const existing = db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.type, "search"),
          sql`${schema.jobs.status} IN ('queued', 'running')`,
          sql`json_extract(${schema.jobs.payload}, '$.trackId') = ${item.dbTrackId}`,
        ),
      )
      .limit(1)
      .get();

    if (!existing) {
      createJob({
        type: "search",
        status: "queued",
        priority: 3,
        payload: JSON.stringify({
          trackId: item.dbTrackId,
          playlistId: payload.playlistId,
          title: item.track.title,
          artist: item.track.artist,
          album: item.track.album,
          durationMs: item.track.durationMs,
          queryIndex: 0,
        }),
        parentJobId: job.id,
      });
    }
  }

  completeJob(job.id, {
    playlistId: payload.playlistId,
    playlistName,
    confirmed: result.confirmed.length,
    pending: result.pending.length,
    notFound: result.notFound.length,
    total: result.total,
  });
}
