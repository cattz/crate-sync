/**
 * Backfill the match_labels corpus from historical rejection rows (bg58).
 *
 * Permanent rejections whose reason encodes a validation failure (score below
 * threshold, duration mismatch) become approximate `false_positive` labels
 * with `source: "backfill"`. Unparseable rows are skipped and counted.
 *
 * Idempotent: all existing backfill labels are deleted and reconstructed.
 *
 * Usage: pnpm exec tsx scripts/backfill-match-labels.ts [--db path/to.db]
 */
import { eq, isNull, and } from "drizzle-orm";
import { getDb } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import {
  parseRejectionReason,
  candidateFromParsed,
} from "../src/matching/label-backfill.js";

const dbArgIdx = process.argv.indexOf("--db");
const dbPath = dbArgIdx >= 0 ? process.argv[dbArgIdx + 1] : undefined;
const db = getDb(dbPath);

// Reconstruct from scratch — deleting only backfill labels keeps
// review/verify labels untouched.
const deleted = db
  .delete(schema.matchLabels)
  .where(eq(schema.matchLabels.source, "backfill"))
  .run().changes;

// Only permanent rejections: transient cooldowns (timeouts, network) say
// nothing about match quality.
const rows = db
  .select()
  .from(schema.rejections)
  .where(isNull(schema.rejections.expiresAt))
  .all();

let inserted = 0;
let skipped = 0;

for (const row of rows) {
  const parsed = parseRejectionReason(row.reason);
  const candidate = parsed ? candidateFromParsed(parsed, row.fileKey) : null;
  if (!parsed || !candidate) {
    skipped++;
    continue;
  }

  const track = db
    .select()
    .from(schema.tracks)
    .where(eq(schema.tracks.id, row.trackId))
    .get();
  if (!track) {
    skipped++;
    continue;
  }

  db.insert(schema.matchLabels)
    .values({
      label: "false_positive",
      context: "post-download",
      trackId: row.trackId,
      expected: JSON.stringify({
        title: track.title,
        artist: track.artist,
        album: track.album ?? undefined,
        durationMs: track.durationMs,
        isrc: track.isrc ?? undefined,
      }),
      candidate: JSON.stringify(candidate),
      score: parsed.kind === "score" ? parsed.score : undefined,
      threshold: parsed.kind === "score" ? parsed.threshold : undefined,
      strictness: parsed.kind === "score" ? parsed.strictness : undefined,
      source: "backfill",
      createdAt: row.createdAt,
    })
    .run();
  inserted++;
}

console.log(
  `Backfill complete: ${inserted} labels inserted (${deleted} prior backfill labels replaced), ${skipped} rejection rows skipped as unparseable/orphaned, ${rows.length} permanent rejections scanned.`,
);
