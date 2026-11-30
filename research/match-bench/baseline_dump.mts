// Option 0: score bench pairs with crate-sync's PRODUCTION search-time path
// scoring (rankPathCandidates + the DownloadService FuzzyMatchStrategy), with
// NO duration: stage 1 is filename-only. Read-only.
//
// Usage (from crate-sync root):
//   pnpm exec tsx research/match-bench/baseline_dump.mts results/pairs.jsonl results/baseline.csv
import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../../src/config.js";
import { FuzzyMatchStrategy } from "../../src/matching/fuzzy.js";
import { rankPathCandidates } from "../../src/matching/filename-candidates.js";

const [, , inPath, outPath] = process.argv;
if (!inPath || !outPath) {
  console.error("usage: baseline_dump.mts <pairs.jsonl> <out.csv>");
  process.exit(2);
}

const matching = loadConfig().matching;
// Same construction as src/services/download-service.ts (DownloadService ctor)
const matcher = new FuzzyMatchStrategy({
  autoAcceptThreshold: matching?.autoAcceptThreshold ?? 0.9,
  reviewThreshold: matching?.reviewThreshold ?? 0.7,
  context: "soulseek",
  weights: matching?.soulseekWeights,
  artistRejectThreshold: 0.3,
});

const lines = readFileSync(inPath, "utf-8").split("\n").filter(Boolean);
const out = ["id,score"];
for (const line of lines) {
  const p = JSON.parse(line) as { id: string; artist: string; title: string; path: string };
  const matches = rankPathCandidates(matcher, { title: p.title, artist: p.artist }, p.path);
  out.push(`${p.id},${matches.length ? matches[0].score.toFixed(6) : "0"}`);
}
writeFileSync(outPath, out.join("\n") + "\n");
console.error(`baseline: scored ${lines.length} pairs -> ${outPath}`);
