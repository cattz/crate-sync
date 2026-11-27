/**
 * Build a frozen backtest snapshot (bg88).
 *
 * A snapshot directory holds point-in-time copies of the app DB and of
 * slskd's search history, plus the corpus derived from them:
 *
 *   crate-sync.db, slskd-search*.db   frozen copies (never the live files)
 *   tracks.jsonl, searches.jsonl, truth.jsonl, manifest.json
 *
 * slskd only retains searches for 24 h, so cut snapshots regularly: every
 * snapshot adds a day of full-fidelity search responses.
 *
 * Usage:
 *   pnpm exec tsx scripts/backtest-snapshot.ts [--snapshot data/backtest/20261127]
 *       [--db data/crate-sync.db] [--slskd-db slskd/data/data/search.db]
 *
 * Copies are only made when the snapshot does not have them yet; the derived
 * files are always rebuilt from the copies. --skip-searches rebuilds tracks
 * and truth only (the search pass takes minutes).
 */
import Database from "better-sqlite3";
import { createWriteStream, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import {
  buildQueryIndex,
  buildTruth,
  flattenStoredResponses,
  passesTitleGate,
  type CorpusSearch,
  type CorpusTrack,
  type PlacedRow,
  type RejectionRow,
} from "../src/matching/backtest/corpus.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
const dir = resolve(arg("--snapshot") ?? `data/backtest/${today}`);
const liveDb = resolve(arg("--db") ?? "data/crate-sync.db");
const liveSlskd = resolve(arg("--slskd-db") ?? "slskd/data/data/search.db");

mkdirSync(dir, { recursive: true });

/** Consistent copy of a live SQLite DB (online backup API, read-only source). */
async function copyDb(source: string, target: string): Promise<void> {
  if (existsSync(target)) return;
  if (!existsSync(source)) {
    console.log(`  (skipped: ${source} not found)`);
    return;
  }
  console.log(`  copying ${source}`);
  const src = new Database(source, { readonly: true, fileMustExist: true });
  await src.backup(target);
  src.close();
}

/** Open one of OUR copies read-only. Copies of WAL databases need the journal mode reset first. */
function openCopy(path: string): Database.Database {
  const rw = new Database(path, { fileMustExist: true });
  rw.pragma("journal_mode = DELETE");
  rw.close();
  return new Database(path, { readonly: true, fileMustExist: true });
}

async function writeJsonl<T>(path: string, rows: Iterable<T>): Promise<number> {
  const out = createWriteStream(path);
  let n = 0;
  for (const row of rows) {
    if (!out.write(JSON.stringify(row) + "\n")) await once(out, "drain");
    n++;
  }
  out.end();
  await once(out, "finish");
  return n;
}

console.log(`Snapshot: ${dir}`);
await copyDb(liveDb, join(dir, "crate-sync.db"));
await copyDb(liveSlskd, join(dir, `slskd-search-${today.slice(0, 6)}.db`));

// ---------------------------------------------------------------------------
// Tracks and truth, from the app DB copy
// ---------------------------------------------------------------------------
const app = openCopy(join(dir, "crate-sync.db"));

// Only tracks that went through acquisition: a title-only query would
// otherwise attribute a search to every library track sharing the title.
const tracks = app
  .prepare(
    `SELECT id, title, artist, album, duration_ms AS durationMs, isrc FROM tracks
     WHERE id IN (SELECT track_id FROM downloads UNION SELECT track_id FROM rejections)`,
  )
  .all()
  .map((t: any) => ({ ...t, album: t.album ?? undefined, isrc: t.isrc ?? undefined })) as CorpusTrack[];

const rejections = app
  .prepare(
    `SELECT track_id AS trackId, file_key AS fileKey, reason, expires_at AS expiresAt
     FROM rejections WHERE context = 'source_acquisition'`,
  )
  .all() as RejectionRow[];

const placed = app
  .prepare(
    `SELECT track_id AS trackId, source_id AS sourceId, source_key AS sourceKey, status,
            verify_status AS verifyStatus, verify_method AS verifyMethod
     FROM downloads`,
  )
  .all() as PlacedRow[];

const truth = buildTruth(rejections, placed);
app.close();

const trackCount = await writeJsonl(join(dir, "tracks.jsonl"), tracks);
const truthCount = await writeJsonl(join(dir, "truth.jsonl"), truth);
console.log(`  ${trackCount} tracks, ${truthCount} truth rows`);

if (process.argv.includes("--skip-searches") && existsSync(join(dir, "searches.jsonl"))) {
  console.log("Done (searches.jsonl kept as is).");
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Searches, from every slskd copy in the snapshot
// ---------------------------------------------------------------------------
const queryIndex = buildQueryIndex(tracks);
const trackById = new Map(tracks.map((t) => [t.id, t]));
const searchesOut = createWriteStream(join(dir, "searches.jsonl"));

const sources: Record<string, { searches: number; attributed: number; lostResponses: number; files: number; kept: number }> = {};

for (const name of readdirSync(dir).filter((f) => /^slskd-search.*\.db$/.test(f)).sort()) {
  const source = name.replace(/^slskd-search-?/, "").replace(/\.db$/, "") || "unknown";
  const stats = { searches: 0, attributed: 0, lostResponses: 0, files: 0, kept: 0 };
  sources[source] = stats;
  console.log(`  reading ${name}`);

  const db = openCopy(join(dir, name));
  const rows = db
    .prepare(`SELECT Id, SearchText, StartedAt, FileCount, ResponsesJson FROM Searches`)
    .iterate() as IterableIterator<{
    Id: string;
    SearchText: string | null;
    StartedAt: string;
    FileCount: number;
    ResponsesJson: string | null;
  }>;

  for (const row of rows) {
    stats.searches++;
    const owners = queryIndex.get(row.SearchText ?? "");
    if (!owners) continue;

    // slskd sometimes keeps the count but not the responses: unusable.
    const responses = row.ResponsesJson ?? "[]";
    if (row.FileCount > 0 && responses.length <= 2) {
      stats.lostResponses++;
      continue;
    }
    const files = flattenStoredResponses(responses);
    stats.attributed++;
    stats.files += files.length;

    for (const { trackId, label } of owners) {
      const track = trackById.get(trackId)!;
      const kept = files.filter((f) => passesTitleGate(f, track.title));
      stats.kept += kept.length;
      const search: CorpusSearch = {
        trackId,
        label,
        query: row.SearchText!,
        searchId: row.Id,
        startedAt: row.StartedAt,
        source,
        totalFiles: files.length,
        files: kept,
      };
      if (!searchesOut.write(JSON.stringify(search) + "\n")) await once(searchesOut, "drain");
    }
  }
  db.close();
  console.log(
    `    ${stats.searches} searches, ${stats.attributed} attributed to a track, ` +
      `${stats.lostResponses} without stored responses, ${stats.kept}/${stats.files} files kept`,
  );
}

searchesOut.end();
await once(searchesOut, "finish");

writeFileSync(
  join(dir, "manifest.json"),
  JSON.stringify(
    {
      builtAt: new Date().toISOString(),
      tracks: trackCount,
      truth: {
        total: truthCount,
        byVerdictTier: truth.reduce<Record<string, number>>((acc, t) => {
          const k = `${t.verdict}:${t.tier}`;
          acc[k] = (acc[k] ?? 0) + 1;
          return acc;
        }, {}),
      },
      sources,
    },
    null,
    2,
  ),
);
console.log(`Done. Manifest: ${join(dir, "manifest.json")}`);
