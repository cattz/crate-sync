import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { evalCorpus, type EvalLabel } from "../eval.js";
import { setArtistAliases, type ArtistAlias } from "../normalize.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(currentDir, "fixtures/labels.json");
// bg87: legacy-tag corpus from the Vado Permanente playlists (DJ-Permanente z6d6).
// Refresh pins with: pnpm exec tsx scripts/matcher-eval.ts --fixture <it> --pin
const VADO_FIXTURE = resolve(currentDir, "fixtures/vado-labels.json");

// ---------------------------------------------------------------------------
// Synthetic corpus — verifies the harness itself
// ---------------------------------------------------------------------------

function label(overrides: Partial<EvalLabel> & Pick<EvalLabel, "id" | "label">): EvalLabel {
  return {
    expected: JSON.stringify({ title: "My Song", artist: "My Artist", durationMs: 200_000 }),
    candidate: JSON.stringify({ title: "My Song", artist: "My Artist", durationMs: 200_000 }),
    threshold: 0.5,
    ...overrides,
  };
}

describe("evalCorpus (synthetic)", () => {
  it("counts an obviously-wrong false positive as fixed", () => {
    const report = evalCorpus([
      label({
        id: "fp-1",
        label: "false_positive",
        candidate: JSON.stringify({ title: "Completely Unrelated", artist: "Nobody", durationMs: 60_000 }),
      }),
    ]);
    expect(report.falsePositives.total).toBe(1);
    expect(report.falsePositives.fixed).toBe(1);
    expect(report.falsePositives.fooled).toHaveLength(0);
  });

  it("flags a false positive the matcher still accepts as fooled, with a cause", () => {
    const report = evalCorpus([
      label({
        id: "fp-2",
        label: "false_positive",
        // Identical strings — the matcher will accept this pair
        candidate: JSON.stringify({ title: "My Song", artist: "My Artist", durationMs: 200_000 }),
      }),
    ]);
    expect(report.falsePositives.fooled).toHaveLength(1);
    expect(report.falsePositives.fooled[0].cause).toBeDefined();
    expect(report.falsePositives.byCause).toHaveProperty(report.falsePositives.fooled[0].cause!);
  });

  it("keeps a healthy confirmed-good match and flags a broken one as regressed", () => {
    const report = evalCorpus([
      label({ id: "good-1", label: "confirmed_good" }),
      label({
        id: "good-2",
        label: "confirmed_good",
        candidate: JSON.stringify({ title: "Nothing Alike", artist: "Different Person", durationMs: 90_000 }),
      }),
    ]);
    expect(report.confirmedGood.total).toBe(2);
    expect(report.confirmedGood.kept).toBe(1);
    expect(report.confirmedGood.regressed.map((o) => o.id)).toEqual(["good-2"]);
  });

  it("a lowered acceptance threshold (injected regression) is flagged", () => {
    // A near-miss pair that scores somewhere between 0.3 and 0.5: with the
    // real threshold it is fixed; judged against a lowered threshold the
    // same pair counts as fooled — the harness catches threshold loosening.
    const nearMiss = {
      id: "fp-3",
      label: "false_positive" as const,
      expected: JSON.stringify({ title: "Midnight City Lights", artist: "Some Band", durationMs: 200_000 }),
      candidate: JSON.stringify({ title: "Midnight City", artist: "Some Band", durationMs: 260_000 }),
    };
    const strictRun = evalCorpus([{ ...nearMiss, threshold: 0.5 }]);
    const looseRun = evalCorpus([{ ...nearMiss, threshold: null }], { defaultFpThreshold: 0.2 });
    expect(strictRun.falsePositives.fooled.length).toBeLessThanOrEqual(
      looseRun.falsePositives.fooled.length,
    );
    expect(looseRun.falsePositives.fooled).toHaveLength(1);
  });

  it("skips labels without identity instead of inventing outcomes", () => {
    const report = evalCorpus([
      label({
        id: "fp-4",
        label: "false_positive",
        candidate: JSON.stringify({ title: "", artist: "", durationMs: 354_000 }),
      }),
    ]);
    expect(report.outcomes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Fixture invariants — regression guard over the real corpus snapshot.
// Refresh with: pnpm exec tsx scripts/matcher-eval.ts --export-fixture
// ---------------------------------------------------------------------------

interface Fixture {
  labels: EvalLabel[];
  pinnedFalsePositiveIds: string[];
  pinnedConfirmedGoodIds: string[];
  /** Alias table in force when the pins were taken (bg84). */
  artistAliases?: ArtistAlias[];
}

for (const [name, path] of [["labels.json", FIXTURE], ["vado-labels.json", VADO_FIXTURE]] as const) {
describe.skipIf(!existsSync(path))(`matcher eval fixture invariants (${name})`, () => {
  const fixture: Fixture = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : { labels: [], pinnedFalsePositiveIds: [], pinnedConfirmedGoodIds: [] };
  setArtistAliases(fixture.artistAliases ?? []);
  const report = evalCorpus(fixture.labels);
  setArtistAliases([]);
  const outcomeById = new Map(report.outcomes.map((o) => [o.id, o]));

  it("pinned false positives stay rejected by the current matcher", () => {
    const broken = fixture.pinnedFalsePositiveIds.filter((id) => {
      const o = outcomeById.get(id);
      return o != null && o.bad;
    });
    expect(broken, `matcher now accepts known false positives: ${broken.join(", ")}`).toEqual([]);
  });

  it("pinned confirmed-good matches stay at or above the review threshold", () => {
    const broken = fixture.pinnedConfirmedGoodIds.filter((id) => {
      const o = outcomeById.get(id);
      return o != null && o.bad;
    });
    expect(broken, `matcher lost known good matches: ${broken.join(", ")}`).toEqual([]);
  });
});
}
