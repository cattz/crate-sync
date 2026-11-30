import { describe, it, expect } from "vitest";
import { parseVersion, versionFactor } from "../version.js";
import { FuzzyMatchStrategy } from "../fuzzy.js";

// Same cases as research/match-bench/tests/test_parser.py, so the port stays faithful.
describe("parseVersion", () => {
  it.each([
    ["Silence - Radio Edit", "radio", ""],
    ["memories - Nordfold Remix", "remix", "nordfold"],
    ["There's No Other Way - 2012 Remaster", "", ""],
    ["House Music Machine (Original Mix)", "", ""],
    ["Nervous Tics [DJ Tennis Remix]", "remix", "dj tennis"],
    ["Jazzmin (Extended Mix)", "extended", ""],
    ["Guilt (Instrumental)", "instrumental", ""],
    ["It's The Nighttime - Live at ACL", "live", ""],
    ["Seventeen (Soulwax Remix)", "remix", "soulwax"],
    ["Mr. Brightside (Extended Mix) Clean 132", "extended", ""],
    ["Wasted (feat. Alice Gray)", "", ""],
    ["Beto's Horns - fred remix", "remix", "fred"],
    ["03 - Four to the Floor Thin White Duke mix short version", "radio", ""],
    ["Playtime Club Mix", "extended", ""],
    ["Mr. Brightside (In The Style Of The Killers)", "karaoke", ""],
    ["Changes", "", ""],
    ["Dance On - Radio-Edit", "radio", ""],
    ["Hip-Hop Hooray - Pete Rock-Remix", "remix", "pete rock"],
    ["7 Days, 7 Weeks", "", ""],
    ["dEUS - 7 Days, 7 Weeks", "", ""],
    ["12 Days of Christmas", "", ""],
    ['Flux (12" Version)', "extended", ""],
    ["Blue Monday (12 Inch Version)", "extended", ""],
    ['Ceremony - 7" Version', "radio", ""],
  ])("%s → %s %s", (title, kind, remixer) => {
    expect(parseVersion(title)).toEqual({ kind, remixer });
  });
});

describe("versionFactor", () => {
  const v = parseVersion;
  it("orders mismatches: same > extended cut > other remix", () => {
    expect(versionFactor(v("Jazzmin"), v("Jazzmin"))).toBe(1);
    expect(versionFactor(v("Jazzmin"), v("Jazzmin (Extended Mix)"))).toBeLessThan(1);
    expect(versionFactor(v("Jazzmin"), v("Jazzmin (X Remix)"))).toBeLessThan(
      versionFactor(v("Jazzmin"), v("Jazzmin (Extended Mix)")),
    );
  });
  it("lets a karaoke playlist entry resolve to the original (bg85), never the reverse", () => {
    expect(versionFactor(v("Munich (In The Style Of The Editors)"), v("Munich"))).toBe(1);
    expect(versionFactor(v("Munich"), v("Munich (In The Style Of The Editors)"))).toBeLessThan(0.3);
  });
  it("compares remixers", () => {
    expect(versionFactor(v("A (Soulwax Remix)"), v("A - Soulwax Remix"))).toBe(1);
    expect(versionFactor(v("A (Soulwax Remix)"), v("A (Moby Remix)"))).toBeLessThan(1);
  });
});

describe("FuzzyMatchStrategy versionAware", () => {
  const base = { autoAcceptThreshold: 0.9, reviewThreshold: 0.7, context: "soulseek" as const };
  const src = { artist: "Bonafique", title: "Jazzmin" };
  const cands = [
    { artist: "Bonafique", title: "Jazzmin (Extended Mix)" },
    { artist: "Bonafique", title: "Jazzmin" },
  ];

  it("off by default: the extended cut ties the plain one", () => {
    const [a, b] = new FuzzyMatchStrategy(base).match(src, cands);
    expect(a.score).toBeCloseTo(b.score, 5);
    expect(a.breakdown?.version).toBeUndefined();
  });

  it("on: the requested cut ranks first and the factor is reported", () => {
    const [first, second] = new FuzzyMatchStrategy({ ...base, versionAware: true }).match(src, cands);
    expect(first.candidate.title).toBe("Jazzmin");
    expect(second.score).toBeLessThan(first.score);
    expect(second.breakdown?.version).toBeLessThan(1);
  });
});
