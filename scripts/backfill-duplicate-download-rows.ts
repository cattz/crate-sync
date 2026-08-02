/**
 * Converge pre-existing duplicate active download rows (bg67).
 *
 * `handleDownload` and (as of bg67) every insert site in `search.ts` now
 * reuse the existing non-done row for a track+playlist instead of inserting
 * a new one, so this class of duplicate stops accumulating going forward.
 * This is the one-time cleanup for rows that already duplicated before that
 * fix landed: for every track+playlist pair with more than one non-terminal
 * (`status != "done"`) row, keeps the newest and deletes the rest — the
 * same convergence `findReusableDownloadRow` already applies live on every
 * new attempt.
 *
 * Idempotent and safe to re-run: `mise run health:check`'s "duplicate
 * active rows" count should be 0 after this and should stay there.
 *
 * Usage: pnpm exec tsx scripts/backfill-duplicate-download-rows.ts [--db path/to.db]
 */
import { getDb } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { findReusableDownloadRow } from "../src/jobs/handlers/search.js";

const dbArgIdx = process.argv.indexOf("--db");
const dbPath = dbArgIdx >= 0 ? process.argv[dbArgIdx + 1] : undefined;
const db = getDb(dbPath);

const all = db.select().from(schema.downloads).all();
const nonTerminal = all.filter((d) => d.status !== "done" && d.status !== "failed");

const pairs = new Set<string>();
for (const d of nonTerminal) {
  if (!d.playlistId) continue;
  pairs.add(`${d.trackId}::${d.playlistId}`);
}

let pairsWithDuplicates = 0;
let rowsDeleted = 0;
const before = all.length;

for (const key of pairs) {
  const [trackId, playlistId] = key.split("::");
  const beforeCount = nonTerminal.filter((d) => d.trackId === trackId && d.playlistId === playlistId).length;
  if (beforeCount <= 1) continue;

  findReusableDownloadRow(db, trackId, playlistId); // converges as a side effect
  pairsWithDuplicates++;
  rowsDeleted += beforeCount - 1;
}

const after = db.select().from(schema.downloads).all().length;

console.log(
  `Backfill complete: ${pairsWithDuplicates} track/playlist pair(s) had duplicates, ` +
    `${rowsDeleted} surplus row(s) deleted (${before} → ${after} total download rows).`,
);
