/**
 * Converge pre-existing duplicate "done" download rows (bg75).
 *
 * `placeSyncMatch` (search.ts) now reuses an existing `done` row for a
 * track+playlist instead of inserting a new one on every re-search, so
 * this class of duplicate stops accumulating going forward. This is the
 * one-time cleanup for rows that already duplicated before that fix
 * landed: for every track+playlist pair with more than one row where at
 * least one is `done`, keeps the newest (by createdAt) and deletes the
 * rest — the same convergence `findReusableDownloadRow(..., { includeDone:
 * true })` already applies live on every new placement.
 *
 * Idempotent and safe to re-run.
 *
 * Usage: pnpm exec tsx scripts/backfill-duplicate-done-rows.ts [--db path/to.db]
 */
import { eq } from "drizzle-orm";
import { getDb } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { findReusableDownloadRow } from "../src/jobs/handlers/search.js";

const dbArgIdx = process.argv.indexOf("--db");
const dbPath = dbArgIdx >= 0 ? process.argv[dbArgIdx + 1] : undefined;
const db = getDb(dbPath);

const all = db.select().from(schema.downloads).all();
const before = all.length;

const pairsWithDone = new Set<string>();
for (const d of all) {
  if (d.status !== "done" || !d.playlistId) continue;
  pairsWithDone.add(`${d.trackId}::${d.playlistId}`);
}

let pairsWithDuplicates = 0;
let rowsDeleted = 0;

for (const key of pairsWithDone) {
  const [trackId, playlistId] = key.split("::");
  const beforeCount = all.filter((d) => d.trackId === trackId && d.playlistId === playlistId).length;
  if (beforeCount <= 1) continue;

  findReusableDownloadRow(db, trackId, playlistId, { includeDone: true }); // converges as a side effect
  pairsWithDuplicates++;
  rowsDeleted += beforeCount - 1;
}

const after = db.select().from(schema.downloads).all().length;

// Repair: convergence above can delete the exact row a *pending* soulseek-
// target review match points at (placed-file verification), since it
// doesn't know about that reference. Re-point any such match to the
// surviving row with the same file path for the same track, so Confirm/
// Reject and audio playback keep working. Only `pending` matters —
// confirmed/rejected are terminal and never re-read targetId afterward.
const allDownloadsAfter = db.select().from(schema.downloads).all();
const downloadIdsAfter = new Set(allDownloadsAfter.map((d) => d.id));
const danglingPending = db
  .select()
  .from(schema.matches)
  .all()
  .filter((m) => m.targetType === "soulseek" && m.status === "pending" && !downloadIdsAfter.has(m.targetId));

let repaired = 0;
let unrepaired = 0;
for (const m of danglingPending) {
  let filePath: string | undefined;
  try {
    filePath = m.targetMeta ? JSON.parse(m.targetMeta).filePath : undefined;
  } catch {
    // malformed targetMeta — nothing to repair against
  }
  const replacement = filePath
    ? allDownloadsAfter.find((d) => d.trackId === m.sourceId && d.filePath === filePath)
    : undefined;

  if (!replacement) {
    unrepaired++;
    continue;
  }
  db.update(schema.matches).set({ targetId: replacement.id }).where(eq(schema.matches.id, m.id)).run();
  repaired++;
}

console.log(
  `Backfill complete: ${pairsWithDuplicates} track/playlist pair(s) had duplicate "done" rows, ` +
    `${rowsDeleted} surplus row(s) deleted (${before} → ${after} total download rows). ` +
    `Pending review matches re-pointed: ${repaired} repaired, ${unrepaired} left dangling (no matching survivor found).`,
);
