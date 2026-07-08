/**
 * Matcher eval harness (bg58 part 2).
 *
 * Replays the match_labels corpus through the current FuzzyMatchStrategy and
 * reports precision/recall against known outcomes, a per-cause grouping of
 * surviving false positives, and a diff vs the previous run.
 *
 * Run this (mise run matcher:eval) before and after any matcher/normalization
 * change — a false positive that stops being accepted is a fix, a
 * confirmed-good match that drops below review is a regression.
 *
 * Usage:
 *   pnpm exec tsx scripts/matcher-eval.ts [--db path/to.db]
 *   pnpm exec tsx scripts/matcher-eval.ts --export-fixture   # refresh vitest fixture
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { getDb } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { evalCorpus, type EvalLabel } from "../src/matching/eval.js";

const LAST_RUN_PATH = "./data/matcher-eval-last.json";
const FIXTURE_PATH = "./src/matching/__tests__/fixtures/labels.json";

const dbArgIdx = process.argv.indexOf("--db");
const dbPath = dbArgIdx >= 0 ? process.argv[dbArgIdx + 1] : undefined;
const exportFixture = process.argv.includes("--export-fixture");

const db = getDb(dbPath);
const labels: EvalLabel[] = db.select().from(schema.matchLabels).all();

if (labels.length === 0) {
  console.log("No labels in match_labels — run `mise run labels:backfill` or review some matches first.");
  process.exit(0);
}

const report = evalCorpus(labels);

// ---------------------------------------------------------------------------
// Fixture export: snapshot the corpus + pin currently-healthy invariants
// ---------------------------------------------------------------------------
if (exportFixture) {
  // Pin only labels that are healthy RIGHT NOW — the vitest invariants assert
  // they stay healthy, catching regressions without failing on known issues.
  const pinnedFalsePositiveIds = report.outcomes
    .filter((o) => o.label === "false_positive" && !o.bad)
    .map((o) => o.id);
  const pinnedConfirmedGoodIds = report.outcomes
    .filter((o) => o.label === "confirmed_good" && !o.bad)
    .map((o) => o.id);

  const fixture = {
    generatedAt: new Date().toISOString(),
    labels: labels.map((l) => ({
      id: l.id,
      label: l.label,
      context: l.context,
      expected: l.expected,
      candidate: l.candidate,
      score: l.score,
      threshold: l.threshold,
    })),
    pinnedFalsePositiveIds,
    pinnedConfirmedGoodIds,
  };

  mkdirSync(dirname(resolve(FIXTURE_PATH)), { recursive: true });
  writeFileSync(FIXTURE_PATH, JSON.stringify(fixture, null, 2));
  console.log(
    `Fixture written to ${FIXTURE_PATH}: ${fixture.labels.length} labels, ` +
      `${pinnedFalsePositiveIds.length} pinned false positives, ` +
      `${pinnedConfirmedGoodIds.length} pinned confirmed-good.`,
  );
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const { falsePositives: fp, confirmedGood: good } = report;

console.log(`\n=== Matcher eval — ${labels.length} labels ===\n`);
console.log(`False positives: ${fp.total}`);
console.log(`  fixed (matcher now rejects):   ${fp.fixed}`);
console.log(`  fooled (matcher still accepts): ${fp.fooled.length}`);
if (Object.keys(fp.byCause).length > 0) {
  console.log(`  by cause:`);
  for (const [cause, count] of Object.entries(fp.byCause).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${cause.padEnd(24)} ${count}`);
  }
}
console.log(`\nConfirmed good: ${good.total}`);
console.log(`  kept (≥ review threshold):  ${good.kept}`);
console.log(`  regressed (< review):       ${good.regressed.length}`);

for (const o of good.regressed.slice(0, 10)) {
  console.log(
    `    REGRESSED ${o.score.toFixed(2)}  "${o.expected.artist} - ${o.expected.title}" vs "${o.candidate.artist} - ${o.candidate.title}"`,
  );
}
for (const o of fp.fooled.slice(0, 10)) {
  console.log(
    `    FOOLED [${o.cause}] ${o.score.toFixed(2)} > ${o.threshold.toFixed(2)}  "${o.expected.artist} - ${o.expected.title}" vs "${o.candidate.artist} - ${o.candidate.title}"`,
  );
}

// ---------------------------------------------------------------------------
// Diff vs last run
// ---------------------------------------------------------------------------
interface LastRun {
  at: string;
  badIds: string[];
}

const badIds = report.outcomes.filter((o) => o.bad).map((o) => o.id).sort();

if (existsSync(LAST_RUN_PATH)) {
  try {
    const last: LastRun = JSON.parse(readFileSync(LAST_RUN_PATH, "utf8"));
    const lastSet = new Set(last.badIds);
    const nowSet = new Set(badIds);
    const newlyBad = badIds.filter((id) => !lastSet.has(id));
    const newlyGood = last.badIds.filter((id) => !nowSet.has(id));
    console.log(`\nDiff vs last run (${last.at}):`);
    console.log(`  newly bad:  ${newlyBad.length}${newlyBad.length ? "  ← investigate!" : ""}`);
    console.log(`  newly good: ${newlyGood.length}`);
  } catch {
    console.log(`\n(could not read last run for diff)`);
  }
}

mkdirSync(dirname(resolve(LAST_RUN_PATH)), { recursive: true });
writeFileSync(LAST_RUN_PATH, JSON.stringify({ at: new Date().toISOString(), badIds } satisfies LastRun, null, 2));
console.log(`\nRun snapshot saved to ${LAST_RUN_PATH}.\n`);
