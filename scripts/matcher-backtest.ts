/**
 * Matcher backtest (bg88): replay ranking strategies over a frozen snapshot
 * and report what each would have downloaded, as a delta against a baseline.
 *
 * Usage:
 *   pnpm exec tsx scripts/matcher-backtest.ts [--snapshot data/backtest/<id>]
 *       [--strategy name[,name…]] [--baseline baseline]
 *       [--tiers gold,silver] [--split all|tune|holdout] [--source 202611]
 *       [--list] [--policy]
 *
 * --policy replays retry budgets over rejection history instead (needs only
 * the app DB copy in the snapshot).
 */
import Database from "better-sqlite3";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import {
  buildEpisodes,
  historySearches,
  HISTORY_SOURCE,
  readJsonl,
  type CorpusSearch,
  type CorpusTrack,
  type TruthRow,
  type TruthTier,
} from "../src/matching/backtest/corpus.js";
import {
  diffRuns,
  replayRetryBudget,
  simulateEpisode,
  splitOf,
  summarize,
  type EpisodeResult,
  type StrategyReport,
  type TrackHistory,
} from "../src/matching/backtest/simulate.js";
import { buildStrategies } from "../src/matching/backtest/strategies.js";
import {
  audioTruth,
  linkEvidence,
  mergeAudioTruth,
  type FileEvidence,
  type PlacedFile,
} from "../src/matching/backtest/evidence.js";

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
const config = loadConfig();
const strategies = buildStrategies(config.matching, config.download);

if (process.argv.includes("--list")) {
  for (const s of Object.values(strategies)) console.log(`${s.name.padEnd(22)} ${s.description}`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Retry-budget policy replay
// ---------------------------------------------------------------------------
if (process.argv.includes("--policy")) {
  const db = new Database(join(dir, "crate-sync.db"), { readonly: true, fileMustExist: true });
  const history = new Map<string, TrackHistory>();
  const rows = db
    .prepare(
      `SELECT track_id AS trackId, created_at AS createdAt FROM rejections
       WHERE expires_at IS NULL AND (reason IS NULL OR reason NOT LIKE 'User rejected%')`,
    )
    .all() as Array<{ trackId: string; createdAt: number }>;
  for (const r of rows) {
    const h = history.get(r.trackId) ?? { trackId: r.trackId, rejectionTimes: [], placedAt: null };
    h.rejectionTimes.push(r.createdAt);
    history.set(r.trackId, h);
  }
  const placed = db
    .prepare(
      `SELECT track_id AS trackId, MIN(completed_at) AS placedAt FROM downloads
       WHERE status = 'done' AND source_id = 'soulseek' AND completed_at IS NOT NULL GROUP BY track_id`,
    )
    .all() as Array<{ trackId: string; placedAt: number }>;
  for (const p of placed) {
    const h = history.get(p.trackId);
    if (h) h.placedAt = p.placedAt;
  }
  db.close();

  const all = [...history.values()];
  const total = all.reduce((n, h) => n + h.rejectionTimes.length, 0);
  console.log(`\n=== Retry-budget replay — ${all.length} tracks, ${total} validation rejections ===\n`);
  console.log("budget  downloads avoided  tracks shelved  real placements lost");
  for (const r of replayRetryBudget(all, [3, 5, 10, 20, 50])) {
    const pct = ((r.downloadsAvoided / total) * 100).toFixed(0);
    console.log(
      `${String(r.budget).padStart(6)}  ${String(r.downloadsAvoided).padStart(10)} (${pct.padStart(2)}%)  ` +
        `${String(r.tracksShelved).padStart(14)}  ${String(r.placementsLost).padStart(20)}`,
    );
  }
  console.log();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Ranking backtest
// ---------------------------------------------------------------------------
const baselineName = arg("--baseline") ?? "baseline";
const names = (arg("--strategy") ?? Object.keys(strategies).join(",")).split(",").filter(Boolean);
if (!names.includes(baselineName)) names.unshift(baselineName);
for (const n of names) {
  if (!strategies[n]) {
    console.error(`Unknown strategy "${n}". Use --list.`);
    process.exit(1);
  }
}
const tiers = new Set((arg("--tiers") ?? "gold,silver").split(",")) as Set<TruthTier>;
const split = arg("--split") ?? "all";
const sourceFilter = arg("--source");

const tracks: CorpusTrack[] = [];
for await (const t of readJsonl<CorpusTrack>(join(dir, "tracks.jsonl"))) tracks.push(t);
let truth: TruthRow[] = [];
for await (const t of readJsonl<TruthRow>(join(dir, "truth.jsonl"))) truth.push(t);

// ---------------------------------------------------------------------------
// Audio truth from the evidence cache, when the snapshot has one
// ---------------------------------------------------------------------------
const evidenceFiles: FileEvidence[] = [];
for await (const f of readJsonl<FileEvidence>(join(dir, "files.jsonl"))) evidenceFiles.push(f);
if (evidenceFiles.length > 0 && !process.argv.includes("--no-audio")) {
  const db = new Database(join(dir, "crate-sync.db"), { readonly: true, fileMustExist: true });
  const placed = db
    .prepare(`SELECT track_id AS trackId, source_key AS sourceKey, file_path AS filePath FROM downloads WHERE source_id = 'soulseek'`)
    .all() as PlacedFile[];
  db.close();
  const trackIndex = new Map(tracks.map((t) => [t.id, t]));
  const links = linkEvidence(evidenceFiles, placed, truth);
  const audio = links
    .map((l) => (trackIndex.has(l.trackId) ? audioTruth(l, trackIndex.get(l.trackId)!) : null))
    .filter((r): r is TruthRow => r !== null);

  if (process.argv.includes("--audit")) {
    // What the pipeline decided vs what the audio says, per linked file.
    const before = new Map(truth.map((r) => [`${r.trackId}\u0000${r.fileKey}`, r]));
    const table = new Map<string, number>();
    const disagreements: string[] = [];
    const localPath = new Map(links.map((l) => [`${l.trackId}\u0000${l.fileKey}`, l.evidence.path]));
    const csv = ["pipeline,audio,artist,title,audio_says,local_path,on_disk,remote_file"];
    const cell = (v: string) => `"${v.replace(/"/g, '""')}"`;
    for (const a of audio) {
      const b = before.get(`${a.trackId}\u0000${a.fileKey}`);
      const was = b ? `${b.verdict} (${b.kind})` : "unjudged";
      const key = `${was.padEnd(40)} → audio ${a.verdict} (${a.kind})`;
      table.set(key, (table.get(key) ?? 0) + 1);
      if (b && b.verdict !== a.verdict) {
        const t = trackIndex.get(a.trackId)!;
        disagreements.push(`  ${b.verdict} (${b.kind}) → ${a.verdict} (${a.kind})  ${t.artist} - ${t.title}  ←  ${a.fileKey}${a.reason ? `  [${a.reason}]` : ""}`);
        const path = localPath.get(`${a.trackId}\u0000${a.fileKey}`) ?? "";
        csv.push(
          [`${b.verdict} (${b.kind})`, `${a.verdict} (${a.kind})`, t.artist, t.title, a.reason ?? "", path, existsSync(path) ? "yes" : "no", a.fileKey]
            .map(cell)
            .join(","),
        );
      }
    }
    console.log(`\n=== Audio audit — ${evidenceFiles.length} files cached, ${links.length} linked to a judged (track, file), ${audio.length} with an audio verdict ===\n`);
    for (const [k, n] of [...table].sort((x, y) => y[1] - x[1])) console.log(`${String(n).padStart(6)}  ${k}`);
    console.log(`\nDisagreements (${disagreements.length}):`);
    for (const d of disagreements.slice(0, 40)) console.log(d);
    const out = join(dir, "runs", "audit-disagreements.csv");
    mkdirSync(join(dir, "runs"), { recursive: true });
    writeFileSync(out, csv.join("\n") + "\n");
    console.log(`\nAll ${disagreements.length} written to ${out}`);
    console.log();
    process.exit(0);
  }
  truth = mergeAudioTruth(truth, audio);
}
const searches: CorpusSearch[] = [];
for await (const s of readJsonl<CorpusSearch>(join(dir, "searches.jsonl"))) {
  if (sourceFilter && s.source !== sourceFilter) continue;
  if (split !== "all" && splitOf(s.trackId) !== split) continue;
  searches.push(s);
}

// Low-fidelity episodes rebuilt from every judged file (see historySearches).
for (const s of historySearches(truth)) {
  if (sourceFilter && s.source !== sourceFilter) continue;
  if (split !== "all" && splitOf(s.trackId) !== split) continue;
  searches.push(s);
}

const episodes = buildEpisodes(tracks, searches, truth, tiers);
// An episode with no judged file cannot tell strategies apart.
const judged = episodes.filter((e) => e.truth.size > 0);

const runs = new Map<string, EpisodeResult[]>();
for (const name of names) {
  runs.set(name, judged.map((e) => simulateEpisode(strategies[name], e)));
}

const sha = (() => {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
})();

console.log(`\n=== Matcher backtest — ${dir.split("/").pop()} @ ${sha} ===`);
console.log(
  `${episodes.length} episodes (track × search database), ${judged.length} with judged files; ` +
    `tiers ${[...tiers].join("+")}, split ${split}${sourceFilter ? `, source ${sourceFilter}` : ""}\n`,
);

const delta = (v: number, b: number) => (v === b ? "" : ` (${v > b ? "+" : ""}${v - b})`);
const col = (s: string, w: number) => s.padEnd(w);

/** Real search responses and truth-only history answer different questions: report them apart. */
const groups: Array<{ title: string; keep: (r: EpisodeResult) => boolean }> = [
  { title: "Full search responses (every competing file, with slskd length/bitrate/size)", keep: (r) => r.source !== HISTORY_SOURCE },
  { title: "Judged-file history (paths only; no unjudged competitors, no slskd attributes)", keep: (r) => r.source === HISTORY_SOURCE },
];

const reports: Record<string, StrategyReport[]> = {};
for (const group of groups) {
  const groupReports = names.map((name) => summarize(name, runs.get(name)!.filter(group.keep)));
  if (groupReports[0].episodes === 0) continue;
  reports[group.title] = groupReports;
  const base = groupReports.find((r) => r.strategy === baselineName)!;

  console.log(`--- ${group.title}: ${base.episodes} episodes ---`);
  console.log(
    col("strategy", 20) + col("wrong downloads", 20) + col("bad files ranked", 24) +
      col("good files ranked", 22) + col("solved/solvable", 20) + "first pick bad",
  );
  for (const r of groupReports) {
    console.log(
      col(r.strategy, 20) +
        col(`${r.wrongDownloads}${delta(r.wrongDownloads, base.wrongDownloads)}`, 20) +
        col(`${r.badEligible}/${r.badInCorpus}${delta(r.badEligible, base.badEligible)}`, 24) +
        col(`${r.goodEligible}/${r.goodInCorpus}${delta(r.goodEligible, base.goodEligible)}`, 22) +
        col(`${r.solved}/${r.solvable}${delta(r.solved, base.solved)}`, 20) +
        `${r.firstPick.bad}${delta(r.firstPick.bad, base.firstPick.bad)}`,
    );
  }
  console.log("  coverage:");
  for (const r of groupReports) {
    const steps = r.unknownSteps + r.judgedSteps;
    const pct = steps ? ((r.unknownSteps / steps) * 100).toFixed(0) : "0";
    console.log(
      `    ${col(r.strategy, 20)}unjudged steps ${pct}% (${r.unknownSteps}/${steps}); first pick ` +
        `good ${r.firstPick.good}, bad ${r.firstPick.bad}, unjudged ${r.firstPick.unknown}, none ${r.firstPick.none}`,
    );
  }
  console.log();
}

// ---------------------------------------------------------------------------
// Persist the run and the flips against the baseline
// ---------------------------------------------------------------------------
const runDir = join(dir, "runs");
mkdirSync(runDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const trackById = new Map(tracks.map((t) => [t.id, t]));
const flipFiles: string[] = [];
for (const name of names) {
  if (name === baselineName) continue;
  const flips = diffRuns(runs.get(baselineName)!, runs.get(name)!).map((f) => {
    const t = trackById.get(f.trackId);
    return { ...f, expected: t ? `${t.artist} - ${t.title}` : f.trackId };
  });
  const path = join(runDir, `${stamp}-${name}-flips.jsonl`);
  writeFileSync(path, flips.map((f) => JSON.stringify(f)).join("\n") + (flips.length ? "\n" : ""));
  flipFiles.push(path);
  const lost = flips.filter((f) => f.verdict === "good" && f.change === "dropped");
  if (lost.length > 0) {
    console.log(`${name}: ${lost.length} good files no longer ranked, e.g.`);
    for (const f of lost.slice(0, 5)) console.log(`    ${f.expected}  ←  ${f.fileKey}`);
  }
}
const runPath = join(runDir, `${stamp}.json`);
writeFileSync(
  runPath,
  JSON.stringify(
    { at: new Date().toISOString(), sha, snapshot: dir, tiers: [...tiers], split, source: sourceFilter ?? "all", baseline: baselineName, config: { matching: config.matching, download: config.download }, reports },
    null,
    2,
  ),
);
console.log(`\nRun saved to ${runPath}${flipFiles.length ? `, flips alongside` : ""}.\n`);
