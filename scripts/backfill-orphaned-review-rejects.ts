/**
 * Backfill orphaned review-reject downloads (bg66).
 *
 * `ReviewService.reject()` (and bg63's rescore) used to auto-queue a
 * download by writing a bare `downloads` row with `status: "pending"`.
 * Nothing in the app ever polls or processes that status — no job, no
 * scheduled sweep — so every one of these rows was dead on arrival: the
 * track was silently never re-searched. Found while wiring bg63's rescore
 * cleanup: 89 such rows going back to 2026-07-08.
 *
 * This script recovers the intended effect for each orphaned row: queue a
 * real "search" job (the same mechanism playlist Re-scan uses), deduping
 * against any search job already queued/running for the track, then delete
 * the orphan row — it carries no information a real downloads row (created
 * once the search job runs) won't replace.
 *
 * Idempotent: rows with no resolvable track or no playlist are left in
 * place and counted as skipped rather than silently deleted.
 *
 * Usage: pnpm exec tsx scripts/backfill-orphaned-review-rejects.ts [--db path/to.db]
 */
import { eq, and, sql } from "drizzle-orm";
import { getDb } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";

const dbArgIdx = process.argv.indexOf("--db");
const dbPath = dbArgIdx >= 0 ? process.argv[dbArgIdx + 1] : undefined;
const db = getDb(dbPath);

const orphaned = db
  .select()
  .from(schema.downloads)
  .where(
    and(
      eq(schema.downloads.origin, "review_rejected"),
      eq(schema.downloads.status, "pending"),
    ),
  )
  .all();

let jobsCreated = 0;
let alreadyQueued = 0;
let noPlaylist = 0;
let noTrack = 0;

for (const row of orphaned) {
  const track = db.select().from(schema.tracks).where(eq(schema.tracks.id, row.trackId)).get();
  if (!track) {
    noTrack++;
    continue;
  }

  const existingJob = db
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.type, "search"),
        sql`${schema.jobs.status} IN ('queued', 'running')`,
        sql`json_extract(${schema.jobs.payload}, '$.trackId') = ${row.trackId}`,
      ),
    )
    .limit(1)
    .get();

  if (existingJob) {
    alreadyQueued++;
  } else {
    const playlistTrack = db
      .select({ playlistId: schema.playlistTracks.playlistId })
      .from(schema.playlistTracks)
      .where(eq(schema.playlistTracks.trackId, row.trackId))
      .limit(1)
      .get();

    if (!playlistTrack) {
      noPlaylist++;
      continue;
    }

    db.insert(schema.jobs)
      .values({
        type: "search",
        status: "queued",
        priority: 3,
        payload: JSON.stringify({
          trackId: row.trackId,
          playlistId: playlistTrack.playlistId,
          title: track.title,
          artist: track.artist,
          album: track.album ?? undefined,
          durationMs: track.durationMs,
          queryIndex: 0,
        }),
      })
      .run();
    jobsCreated++;
  }

  db.delete(schema.downloads).where(eq(schema.downloads.id, row.id)).run();
}

console.log(
  `Backfill complete: ${orphaned.length} orphaned rows scanned — ` +
    `${jobsCreated} search jobs created, ${alreadyQueued} already had one queued (row deleted either way), ` +
    `${noPlaylist} skipped (track not in any playlist), ${noTrack} skipped (track no longer exists).`,
);
