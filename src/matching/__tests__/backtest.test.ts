import { describe, it, expect } from "vitest";
import { FuzzyMatchStrategy } from "../fuzzy.js";
import { rankSearchFiles } from "../ranking.js";
import {
  buildEpisodes,
  buildQueryIndex,
  buildTruth,
  flattenStoredResponses,
  passesTitleGate,
  type CorpusSearch,
  type CorpusTrack,
} from "../backtest/corpus.js";
import {
  diffRuns,
  replayRetryBudget,
  simulateEpisode,
  splitOf,
  summarize,
  type Strategy,
} from "../backtest/simulate.js";
import type { SlskdFile } from "../../types/soulseek.js";

const matcherConfig = {
  autoAcceptThreshold: 0.9,
  reviewThreshold: 0.7,
  context: "soulseek" as const,
  artistRejectThreshold: 0.3,
};

const file = (username: string, filename: string, extra: Partial<SlskdFile> = {}): SlskdFile => ({
  username,
  filename,
  size: 1000,
  code: "1",
  ...extra,
});

const track: CorpusTrack = { id: "t1", title: "Changes", artist: "SAARLOOS", durationMs: 200_000 };

const baseline: Strategy = {
  name: "baseline",
  description: "",
  matcher: matcherConfig,
  rank: { allowedFormats: new Set(["mp3", "flac"]), minBitrate: 320 },
};

const search = (label: string, files: SlskdFile[], source = "s1"): CorpusSearch => ({
  trackId: "t1",
  label,
  query: label,
  searchId: `${label}-${source}`,
  startedAt: "2026-11-27",
  source,
  totalFiles: files.length,
  files,
});

describe("rankSearchFiles", () => {
  const options = {
    matcher: new FuzzyMatchStrategy(matcherConfig),
    allowedFormats: new Set(["mp3", "flac"]),
    minBitrate: 320,
  };
  const good = file("a", "Music\\SAARLOOS - Changes.flac", { length: 201 });
  const longVersion = file("b", "Music\\SAARLOOS - Changes (Extended).flac", { length: 420 });

  it("counts what each filter removed", () => {
    const { ranked, counts } = rankSearchFiles(
      [
        good,
        file("c", "Music\\SAARLOOS - Changes.wav"),
        file("d", "Music\\SAARLOOS - Changes.mp3", { bitRate: 128 }),
        file("e", "Music\\David Bowie - Changes.flac"),
        file("f", "Music\\SAARLOOS - Changes.flac"),
      ],
      track,
      { ...options, rejectedKeys: new Set(["f:Music\\SAARLOOS - Changes.flac"]) },
    );
    expect(ranked.map((r) => r.file.username)).toEqual(["a"]);
    expect(counts).toEqual({ total: 5, rejection: 1, format: 1, bitrate: 1, duration: 0, artist: 1, score: 0 });
  });

  it("keeps a duration-conflicting file by default and drops it with the gate", () => {
    expect(rankSearchFiles([good, longVersion], track, options).ranked).toHaveLength(2);
    const gated = rankSearchFiles([good, longVersion], track, { ...options, maxDurationDiffMs: 10_000 });
    expect(gated.ranked.map((r) => r.file.username)).toEqual(["a"]);
    expect(gated.counts.duration).toBe(1);
  });

  it("never gates on an unknown duration", () => {
    const unknownLength = file("g", "Music\\SAARLOOS - Changes.flac");
    const zeroLength = file("h", "Music\\SAARLOOS - Changes.flac", { length: 0 });
    const gated = rankSearchFiles([unknownLength, zeroLength], track, { ...options, maxDurationDiffMs: 5_000 });
    expect(gated.ranked).toHaveLength(2);
    const noExpected = rankSearchFiles([longVersion], { ...track, durationMs: 0 }, { ...options, maxDurationDiffMs: 5_000 });
    expect(noExpected.ranked).toHaveLength(1);
  });

  it("can replay pre-bg79 ranking of artist-unknown paths", () => {
    // The artist-unknown fallback needs the expected artist somewhere in the path.
    const anon = file("j", "01 - Changes.flac");
    expect(rankSearchFiles([anon], track, options).ranked).toHaveLength(0);
    expect(rankSearchFiles([anon], track, { ...options, requireArtistEvidence: false }).ranked).toHaveLength(1);
  });
});

describe("corpus", () => {
  it("flattens stored slskd responses like the live client", () => {
    const files = flattenStoredResponses(
      JSON.stringify([
        {
          Username: "u",
          HasFreeUploadSlot: true,
          QueueLength: 3,
          UploadSpeed: 10,
          Files: [{ Filename: "a\\b.mp3", Size: 5, BitRate: 320, Length: 100, Code: 1, SampleRate: null }],
        },
        { Username: "empty" },
      ]),
    );
    expect(files).toEqual([
      {
        filename: "a\\b.mp3",
        size: 5,
        bitRate: 320,
        sampleRate: undefined,
        bitDepth: undefined,
        length: 100,
        username: "u",
        code: "1",
        hasFreeUploadSlot: true,
        queueLength: 3,
        uploadSpeed: 10,
      },
    ]);
    expect(flattenStoredResponses("[]")).toEqual([]);
  });

  it("prefilters on title only, whatever the artist", () => {
    expect(passesTitleGate(file("u", "David Bowie\\01 - Changes.flac"), "Changes")).toBe(true);
    expect(passesTitleGate(file("u", "David Bowie\\02 - Oh! You Pretty Things.flac"), "Changes")).toBe(false);
    expect(passesTitleGate(file("u", "David Bowie\\cover.jpg"), "Changes")).toBe(false);
  });

  it("indexes every query a track would search for", () => {
    const index = buildQueryIndex([track]);
    expect(index.get("SAARLOOS Changes")).toEqual([{ trackId: "t1", label: "full" }]);
    expect(index.get("Changes")).toEqual([{ trackId: "t1", label: "title-only" }]);
  });

  describe("buildTruth", () => {
    const placed = (over: object) => ({
      trackId: "t1",
      sourceId: "soulseek",
      sourceKey: "a:good.flac",
      status: "done",
      verifyStatus: "passed",
      verifyMethod: "tags",
      ...over,
    });

    it("tiers placements by how they were verified", () => {
      const tier = (over: object) => buildTruth([], [placed(over)])[0]?.tier;
      expect(tier({})).toBe("silver");
      expect(tier({ verifyMethod: "fingerprint" })).toBe("gold");
      expect(tier({ verifyMethod: "manual" })).toBe("gold");
      expect(tier({ verifyMethod: "path" })).toBe("bronze");
      expect(tier({ verifyStatus: "suspect" })).toBe("bronze");
      expect(buildTruth([], [placed({ status: "wishlisted" })])).toEqual([]);
      expect(buildTruth([], [placed({ sourceId: "local:lossless" })])).toEqual([]);
    });

    it("tiers rejections by the evidence behind them and skips transient ones", () => {
      const rej = (reason: string, expiresAt: number | null = null) =>
        buildTruth([{ trackId: "t1", fileKey: "b:x.flac", reason, expiresAt }], [])[0];
      expect(rej("User rejected placed file in review")).toMatchObject({ verdict: "bad", tier: "gold" });
      expect(
        rej('Tag contradiction: file tags name a different artist (tags: "David Bowie - Changes") — placed'),
      ).toMatchObject({ tier: "silver", kind: "tag-contradiction" });
      expect(rej("Duration mismatch: 200.0s difference (expected 164s, got 364s)")).toMatchObject({
        tier: "silver",
        kind: "duration",
      });
      expect(
        rej('Score 0.10 below threshold 0.50 (moderate) — tags: "A - B", file: "C - D"'),
      ).toMatchObject({ tier: "silver", kind: "score" });
      expect(
        rej('Score 0.45 below threshold 0.50 (moderate) — tags: "A - B", file: "C - D"'),
      ).toMatchObject({ tier: "bronze" });
      expect(rej("validation_failed")).toMatchObject({ tier: "bronze" });
      expect(rej("Download timed out", Date.now())).toBeUndefined();
    });

    it("lets a rejection override an earlier placement of the same file", () => {
      const truth = buildTruth(
        [{ trackId: "t1", fileKey: "a:good.flac", reason: "User rejected placed file in review", expiresAt: null }],
        [placed({})],
      );
      expect(truth).toHaveLength(1);
      expect(truth[0]).toMatchObject({ verdict: "bad", tier: "gold" });
    });
  });

  describe("buildEpisodes", () => {
    const tiers = new Set(["gold", "silver"] as const);
    const good = file("a", "SAARLOOS - Changes.flac", { size: 111 });
    const twin = file("b", "saarloos\\changes.flac", { size: 111 });
    const bad = file("c", "David Bowie - Changes.flac", { size: 222 });
    const truth = [
      { trackId: "t1", fileKey: "a:SAARLOOS - Changes.flac", verdict: "good" as const, tier: "silver" as const, kind: "placed" },
      { trackId: "t1", fileKey: "c:David Bowie - Changes.flac", verdict: "bad" as const, tier: "silver" as const, kind: "tag-contradiction" },
    ];

    it("propagates truth to byte-identical files and separates search databases", () => {
      const episodes = buildEpisodes(
        [track],
        [search("full", [good, twin, bad]), search("full", [bad], "s2")],
        truth,
        tiers,
      );
      expect(episodes).toHaveLength(2);
      const first = episodes.find((e) => e.source === "s1")!;
      expect(first.truth.get("b:saarloos\\changes.flac")).toMatchObject({ verdict: "good", propagated: true });
      expect(first.truth.size).toBe(3);
    });

    it("leaves a size unjudged when good and bad files share it", () => {
      const clash = file("d", "Bowie - Changes.flac", { size: 111 });
      const other = file("e", "x - Changes.flac", { size: 111 });
      const episodes = buildEpisodes(
        [track],
        [search("full", [good, clash, other])],
        [...truth, { trackId: "t1", fileKey: "d:Bowie - Changes.flac", verdict: "bad", tier: "silver", kind: "duration" }],
        tiers,
      );
      expect(episodes[0].truth.has("e:x - Changes.flac")).toBe(false);
    });

    it("ignores truth outside the requested tiers and keeps the richest search per label", () => {
      const episodes = buildEpisodes(
        [track],
        [search("full", [good]), search("full", [good, bad])],
        truth.map((t) => ({ ...t, tier: "bronze" as const })),
        tiers,
      );
      expect(episodes[0].truth.size).toBe(0);
      expect(episodes[0].byLabel.get("full")!.files).toHaveLength(2);
    });
  });
});

describe("simulator", () => {
  const tiers = new Set(["gold", "silver"] as const);
  const good = file("a", "SAARLOOS - Changes.flac", { size: 111, length: 200 });
  const wrong = file("c", "SAARLOOS - Changes (Extended Mix).flac", { size: 222, length: 420, hasFreeUploadSlot: true });
  const unknown = file("u", "SAARLOOS - Changes (Live).flac", { size: 333, length: 200 });
  const truth = [
    { trackId: "t1", fileKey: "a:SAARLOOS - Changes.flac", verdict: "good" as const, tier: "silver" as const, kind: "placed" },
    { trackId: "t1", fileKey: "c:SAARLOOS - Changes (Extended Mix).flac", verdict: "bad" as const, tier: "silver" as const, kind: "duration" },
  ];
  const episode = (files: SlskdFile[], label = "full") =>
    buildEpisodes([track], [search(label, files)], truth, tiers)[0];

  it("counts wrong downloads before the first good file", () => {
    const result = simulateEpisode(baseline, episode([good, wrong]));
    expect(result).toMatchObject({ goodInCorpus: 1, badInCorpus: 1, goodEligible: 1, badEligible: 1 });
    expect(result.outcome).toBe("resolved");
    expect(result.walk[0].verdict).toBe("good");
    expect(result.wrongDownloads).toBe(0);
  });

  it("a duration gate removes the wrong version and the diff reports it", () => {
    const gated: Strategy = { ...baseline, name: "gate", rank: { ...baseline.rank, maxDurationDiffMs: 10_000 } };
    const ep = episode([wrong]);
    const before = simulateEpisode(baseline, ep);
    const after = simulateEpisode(gated, ep);
    expect(before).toMatchObject({ wrongDownloads: 1, outcome: "exhausted" });
    expect(after).toMatchObject({ wrongDownloads: 0, outcome: "empty" });
    expect(diffRuns([before], [after])).toEqual([
      { trackId: "t1", source: "s1", fileKey: "c:SAARLOOS - Changes (Extended Mix).flac", verdict: "bad", change: "dropped" },
    ]);
  });

  it("skips unjudged files and reports an unjudgeable walk as unknown", () => {
    const result = simulateEpisode(baseline, episode([unknown]));
    expect(result).toMatchObject({ outcome: "unknown", unknownBeforeEnd: 1, wrongDownloads: 0 });
  });

  it("walks query strategies in production order without retrying a file", () => {
    const ep = buildEpisodes(
      [track],
      [search("title-only", [wrong, good]), search("full", [wrong])],
      truth,
      tiers,
    )[0];
    const result = simulateEpisode(baseline, ep);
    expect(result.walk.map((s) => s.label)).toEqual(["full", "title-only"]);
    expect(result).toMatchObject({ wrongDownloads: 1, outcome: "resolved" });
  });

  it("shelves a track once the retry budget is spent", () => {
    const result = simulateEpisode({ ...baseline, retryBudget: 1 }, episode([wrong]));
    expect(result).toMatchObject({ wrongDownloads: 1, outcome: "shelved" });
  });

  it("summarizes solvable episodes and first picks", () => {
    const report = summarize("baseline", [
      simulateEpisode(baseline, episode([good, wrong])),
      simulateEpisode(baseline, episode([wrong])),
    ]);
    expect(report).toMatchObject({
      episodes: 2,
      wrongDownloads: 1,
      solvable: 1,
      solved: 1,
      goodEligible: 1,
      badEligible: 2,
    });
    expect(report.firstPick).toMatchObject({ good: 1, bad: 1 });
  });

  it("splits tracks deterministically", () => {
    expect(splitOf("abc")).toBe(splitOf("abc"));
    const ids = Array.from({ length: 1000 }, (_, i) => `track-${i}`);
    const tune = ids.filter((id) => splitOf(id) === "tune").length;
    expect(tune).toBeGreaterThan(600);
    expect(tune).toBeLessThan(800);
  });
});

describe("replayRetryBudget", () => {
  it("counts avoided downloads and placements that would be lost", () => {
    const history = [
      { trackId: "never", rejectionTimes: [1, 2, 3, 4, 5], placedAt: null },
      { trackId: "late", rejectionTimes: [1, 2, 3], placedAt: 10 },
      { trackId: "early", rejectionTimes: [20, 30, 40], placedAt: 10 },
      { trackId: "few", rejectionTimes: [1], placedAt: null },
    ];
    expect(replayRetryBudget(history, [3])).toEqual([
      { budget: 3, downloadsAvoided: 2, tracksShelved: 3, placementsLost: 1 },
    ]);
    expect(replayRetryBudget([], [3])[0]).toMatchObject({ downloadsAvoided: 0, tracksShelved: 0 });
  });
});

describe("history episodes", () => {
  it("rebuilds one search per track from judged files, with measured duration when known", async () => {
    const { historySearches, HISTORY_SOURCE } = await import("../backtest/corpus.js");
    const rows = buildTruth(
      [
        { trackId: "t1", fileKey: "u1:a\\SAARLOOS - Changes (Extended).flac", reason: "Duration mismatch: 220.0s difference (expected 200s, got 420s)", expiresAt: null },
        { trackId: "t1", fileKey: "nocolon", reason: "validation_failed", expiresAt: null },
      ],
      [{ trackId: "t1", sourceId: "soulseek", sourceKey: "u2:b\\SAARLOOS - Changes.flac", status: "done", verifyStatus: "passed", verifyMethod: "tags" }],
    );
    const searches = historySearches(rows);
    expect(searches).toHaveLength(1);
    expect(searches[0]).toMatchObject({ trackId: "t1", label: "full", source: HISTORY_SOURCE });
    expect(searches[0].files.map((f) => [f.username, f.length])).toEqual([
      ["u2", undefined],
      ["u1", 420],
    ]);

    // The measured duration lets a duration gate be judged on history too.
    const tiers = new Set(["gold", "silver"] as const);
    const episode = buildEpisodes([track], searches, rows, tiers)[0];
    const gated: Strategy = { ...baseline, rank: { ...baseline.rank, maxDurationDiffMs: 10_000 } };
    expect(simulateEpisode(baseline, episode).badEligible).toBe(1);
    expect(simulateEpisode(gated, episode)).toMatchObject({ badEligible: 0, goodEligible: 1, outcome: "resolved" });
  });
});

describe("audioProof", () => {
  it("confirms on a matching ISRC and only contradicts when every recording has ISRCs", async () => {
    const { audioProof } = await import("../backtest/evidence.js");
    const base = { path: "p", root: "library" as const, size: 1, mtimeMs: 1, readable: true };
    expect(audioProof({ ...base, isrcs: { a: ["GB-AAA-11-00001"] } }, "gbaaa1100001")).toBe("same-recording");
    expect(audioProof({ ...base, tags: { title: "t", artist: "a", isrc: ["GBAAA1100001"] } }, "GBAAA1100001")).toBe("same-recording");
    expect(audioProof({ ...base, isrcs: { a: ["USXXX0000001"], b: ["USXXX0000002"] } }, "GBAAA1100001")).toBe("different-recording");
    expect(audioProof({ ...base, isrcs: { a: ["USXXX0000001"], b: [] } }, "GBAAA1100001")).toBe("unknown");
    expect(audioProof({ ...base, isrcs: {} }, "GBAAA1100001")).toBe("unknown");
    expect(audioProof({ ...base, tags: { title: "t", artist: "a", isrc: [""] } }, "GBAAA1100001")).toBe("unknown");
    expect(audioProof({ ...base, isrcs: { a: ["GBAAA1100001"] } }, undefined)).toBe("unknown");
  });
});

describe("audio truth", () => {
  const base = { root: "library" as const, size: 1, mtimeMs: 1, readable: true };
  const identified = (title: string, artists: string[] | undefined, isrcs: string[] = []) => ({
    ...base,
    path: "/lib/a.flac",
    acoustid: [{ score: 0.95, recordings: [{ id: "mb1", title, artists }] }],
    isrcs: { mb1: isrcs },
  });
  const expected: CorpusTrack = { id: "t1", title: "Changes", artist: "SAARLOOS", durationMs: 200_000, isrc: "DKAAA2400001" };

  it("tiers verdicts by how strong the audio evidence is", async () => {
    const { audioTruth } = await import("../backtest/evidence.js");
    const judge = (evidence: any) => audioTruth({ trackId: "t1", fileKey: "u:f", evidence }, expected);
    expect(judge(identified("Whatever", ["Someone"], ["DKAAA2400001"]))).toMatchObject({ verdict: "good", tier: "gold", kind: "audio:isrc" });
    expect(judge(identified("Changes", ["SAARLOOS"]))).toMatchObject({ verdict: "good", tier: "silver", kind: "audio:strings" });
    expect(judge(identified("Oh! You Pretty Things", ["David Bowie"]))).toMatchObject({ verdict: "bad", tier: "gold", kind: "audio:contradicted" });
    // Same title, other artist: a namesake, but only silver (could be an unknown alias).
    expect(judge(identified("Changes", ["David Bowie"]))).toMatchObject({ verdict: "bad", tier: "silver", kind: "audio:other-artist" });
    // No artist credit, no confident result, nothing identified: no verdict.
    expect(judge(identified("Changes", undefined))).toBeNull();
    expect(judge({ ...base, path: "p", acoustid: [{ score: 0.3, recordings: [{ id: "x", title: "Changes", artists: ["David Bowie"] }] }] })).toBeNull();
    expect(judge({ ...base, path: "p" })).toBeNull();
  });

  it("links placed files by path and slskd files by an unambiguous path tail", async () => {
    const { linkEvidence } = await import("../backtest/evidence.js");
    const lib = { ...base, path: "/lib/pl/SAARLOOS - Changes.flac" };
    const dl = { ...base, root: "slskd" as const, path: "/dl/Hunky Dory/01 - Changes.flac" };
    const shared = { ...base, root: "slskd" as const, path: "/dl/Album/01 - Intro.flac" };
    const truth = [
      { trackId: "t1", fileKey: "u1:Bowie\\Hunky Dory\\01 - Changes.flac", verdict: "bad" as const, tier: "silver" as const, kind: "tag-contradiction" },
      { trackId: "t2", fileKey: "u2:A\\Album\\01 - Intro.flac", verdict: "bad" as const, tier: "silver" as const, kind: "score" },
      { trackId: "t3", fileKey: "u3:B\\Album\\01 - Intro.flac", verdict: "bad" as const, tier: "silver" as const, kind: "score" },
    ];
    const links = linkEvidence(
      [lib, dl, shared],
      [
        { trackId: "t1", sourceKey: "u9:x\\SAARLOOS - Changes.flac", filePath: lib.path },
        { trackId: "t4", sourceKey: null, filePath: lib.path },
      ],
      truth,
    );
    expect(links.map((l) => [l.trackId, l.fileKey, l.evidence.path]).sort()).toEqual([
      ["t1", "u1:Bowie\\Hunky Dory\\01 - Changes.flac", dl.path],
      ["t1", "u9:x\\SAARLOOS - Changes.flac", lib.path],
    ]);
  });

  it("merges audio truth without overriding a human decision", async () => {
    const { mergeAudioTruth } = await import("../backtest/evidence.js");
    const row = (fileKey: string, verdict: "good" | "bad", tier: "gold" | "silver" | "bronze", kind: string) => ({ trackId: "t1", fileKey, verdict, tier, kind });
    const merged = mergeAudioTruth(
      [row("a", "good", "bronze", "placed:suspect:path"), row("b", "bad", "gold", "user-rejected"), row("c", "good", "silver", "placed:passed:tags")],
      [row("a", "bad", "gold", "audio:contradicted"), row("b", "good", "gold", "audio:isrc"), row("c", "bad", "silver", "audio:other-artist"), row("d", "good", "gold", "audio:isrc")],
    );
    const byKey = Object.fromEntries(merged.map((r) => [r.fileKey, r.kind]));
    expect(byKey).toEqual({ a: "audio:contradicted", b: "user-rejected", c: "audio:other-artist", d: "audio:isrc" });
  });
});
