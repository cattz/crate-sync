/**
 * Evidence cache for the backtest (bg88): everything that can be known about
 * each audio file on disk, computed ONCE so validation and fingerprint
 * strategies replay offline.
 *
 * Per file: embedded tags (incl. albumartist, artists[], isrc), measured
 * duration, codec, Chromaprint fingerprint, AcoustID results and the ISRCs
 * MusicBrainz lists for each identified recording.
 *
 * Network-bound (AcoustID ~3 req/s, MusicBrainz 1 req/s) and resumable:
 * rows are appended to <snapshot>/files.jsonl and files already present
 * (same path, size and mtime) are skipped. Safe to stop and re-run.
 *
 * Usage:
 *   pnpm exec tsx scripts/backtest-evidence.ts [--snapshot data/backtest/<id>]
 *       [--limit 200] [--no-network]
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { createEvidenceCollector } from "../src/matching/backtest/collect.js";
import { readJsonl } from "../src/matching/backtest/corpus.js";
import type { FileEvidence } from "../src/matching/backtest/evidence.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function latestSnapshot(): string {
  const root = "data/backtest";
  const dirs = existsSync(root) ? readdirSync(root).filter((d) => /^\d{8}/.test(d)).sort() : [];
  if (dirs.length === 0) {
    console.error("No snapshot found. Run `mise run backtest:snapshot` first.");
    process.exit(1);
  }
  return join(root, dirs[dirs.length - 1]);
}

const dir = resolve(arg("--snapshot") ?? latestSnapshot());
const limit = arg("--limit") ? Number(arg("--limit")) : Infinity;
const noNetwork = process.argv.includes("--no-network");
const config = loadConfig();
const outPath = join(dir, "files.jsonl");
const isrcCachePath = join(dir, "musicbrainz-isrcs.json");

const AUDIO = new Set([".mp3", ".flac", ".wav", ".aiff", ".aif", ".m4a", ".ogg", ".opus"]);

function* walk(root: string): Generator<string> {
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (AUDIO.has(extname(entry.name).toLowerCase())) yield path;
  }
}

const roots: Array<{ kind: FileEvidence["root"]; path: string }> = [
  { kind: "library", path: config.lexicon.downloadRoot },
  { kind: "slskd", path: config.soulseek.downloadDir },
];

const done = new Set<string>();
for await (const row of readJsonl<FileEvidence>(outPath)) done.add(`${row.path}\u0000${row.size}\u0000${row.mtimeMs}`);

const isrcCache: Record<string, string[]> = existsSync(isrcCachePath)
  ? JSON.parse(readFileSync(isrcCachePath, "utf8"))
  : {};

const collector = createEvidenceCollector({
  acoustidApiKey: config.verification?.acoustidApiKey ?? "",
  fpcalcPath: config.verification?.fpcalcPath ?? "fpcalc",
  network: !noNetwork,
  isrcCache,
});
if (!collector.canLookup) console.log("AcoustID lookups disabled (no API key or --no-network): tags and fingerprints only.");

let processed = 0;
let failedLookups = 0;
let skipped = 0;
let identified = 0;
const started = Date.now();

for (const root of roots) {
  for (const path of walk(root.path)) {
    if (processed >= limit) break;
    const stat = statSync(path);
    if (done.has(`${path}\u0000${stat.size}\u0000${stat.mtimeMs}`)) {
      skipped++;
      continue;
    }

    const { row, identified: hit } = await collector.collect(path, root.kind, stat);
    if (!row) {
      failedLookups++;
      continue;
    }
    if (hit) identified++;

    appendFileSync(outPath, JSON.stringify(row) + "\n");
    processed++;
    if (processed % 25 === 0) {
      writeFileSync(isrcCachePath, JSON.stringify(isrcCache));
      const rate = processed / ((Date.now() - started) / 1000);
      console.log(`  ${processed} files (${identified} identified), ${rate.toFixed(2)} files/s`);
    }
  }
}

writeFileSync(isrcCachePath, JSON.stringify(isrcCache));
console.log(
  `Done: ${processed} new, ${skipped} already cached, ${identified} identified by AcoustID, ` +
    `${failedLookups} lookups failed (not cached, re-run to retry). → ${outPath}`,
);
