import { describe, it, expect } from "vitest";
import {
  parseRejectionReason,
  candidateFromParsed,
  rankingCandidateFromParsed,
} from "../label-backfill.js";
import { evalCorpus } from "../eval.js";

describe("parseRejectionReason", () => {
  it("parses a moderate score rejection with tags and file info", () => {
    const parsed = parseRejectionReason(
      'Score 0.42 below threshold 0.50 (moderate) — tags: "Wrong Artist - Wrong Song", file: "Some Artist - Some Title"',
    );
    expect(parsed).toEqual({
      kind: "score",
      score: 0.42,
      threshold: 0.5,
      strictness: "moderate",
      tags: { artist: "Wrong Artist", title: "Wrong Song" },
      file: { artist: "Some Artist", title: "Some Title" },
    });
  });

  it("parses a strict score rejection with tags only (acquisition format)", () => {
    const parsed = parseRejectionReason(
      'Score 0.31 below threshold 0.70 (strict) — tags: "A - B"',
    );
    expect(parsed).toMatchObject({
      kind: "score",
      score: 0.31,
      threshold: 0.7,
      strictness: "strict",
      tags: { artist: "A", title: "B" },
    });
    expect((parsed as any).file).toBeUndefined();
  });

  it("parses a duration mismatch rejection", () => {
    const parsed = parseRejectionReason(
      "Duration mismatch: 161.0s difference (expected 193s, got 354s)",
    );
    expect(parsed).toEqual({ kind: "duration", expectedS: 193, gotS: 354 });
  });

  it("returns null for non-validation reasons", () => {
    expect(parseRejectionReason("Download failed: timeout")).toBeNull();
    expect(parseRejectionReason("Corrupt or unreadable audio file")).toBeNull();
    expect(parseRejectionReason("Stuck in \"Queued, Remotely\" for 6min without progress")).toBeNull();
    expect(parseRejectionReason(null)).toBeNull();
    expect(parseRejectionReason("")).toBeNull();
  });

  it("never invents artist/title from empty tag segments", () => {
    const parsed = parseRejectionReason(
      'Score 0.10 below threshold 0.50 (moderate) — tags: " - "',
    );
    expect(parsed).toMatchObject({ kind: "score" });
    expect((parsed as any).tags).toBeUndefined();
  });
});

describe("candidateFromParsed", () => {
  it("builds a candidate from tags, keeping the remote path", () => {
    const parsed = parseRejectionReason(
      'Score 0.42 below threshold 0.50 (moderate) — tags: "Wrong Artist - Wrong Song", file: "X - Y"',
    )!;
    const candidate = candidateFromParsed(parsed, "user1:@@share\\Music\\file.flac");
    expect(candidate).toMatchObject({
      title: "Wrong Song",
      artist: "Wrong Artist",
      path: "@@share\\Music\\file.flac",
    });
  });

  it("falls back to filename-derived info when tags are absent", () => {
    const parsed = parseRejectionReason(
      'Score 0.42 below threshold 0.50 (moderate) — tags: " - ", file: "File Artist - File Title"',
    )!;
    const candidate = candidateFromParsed(parsed, "u:p");
    expect(candidate).toMatchObject({ title: "File Title", artist: "File Artist" });
  });

  it("returns null when a score rejection has no usable identity", () => {
    const parsed = parseRejectionReason(
      'Score 0.10 below threshold 0.50 (moderate) — tags: " - "',
    )!;
    expect(candidateFromParsed(parsed, "u:p")).toBeNull();
  });

  it("keeps duration evidence for duration rejections", () => {
    const parsed = parseRejectionReason(
      "Duration mismatch: 161.0s difference (expected 193s, got 354s)",
    )!;
    const candidate = candidateFromParsed(parsed, "u:some\\path.flac");
    expect(candidate).toMatchObject({
      durationMs: 354_000,
      expectedDurationMs: 193_000,
      path: "some\\path.flac",
    });
  });
});

describe("tag-contradiction rejections (bg80)", () => {
  const REASON =
    'Tag contradiction: file tags name a different artist (tags: "David Bowie - Changes") — placed on filename only, likely the wrong recording';

  it("parses the tag-contradiction reason", () => {
    expect(parseRejectionReason(REASON)).toEqual({
      kind: "tag-contradiction",
      tags: { artist: "David Bowie", title: "Changes" },
    });
  });

  it("never invents identity from empty tag segments", () => {
    expect(
      parseRejectionReason('Tag contradiction: file tags name a different artist (tags: " - ")'),
    ).toBeNull();
  });

  it("has no post-download (tag view) candidate — tags are what rejected it", () => {
    expect(candidateFromParsed(parseRejectionReason(REASON)!, "u:p\\x.flac")).toBeNull();
  });
});

describe("rankingCandidateFromParsed", () => {
  it("keeps the remote path and tag identity for a tag contradiction", () => {
    const parsed = parseRejectionReason(
      'Tag contradiction: file tags name a different artist (tags: "David Bowie - Changes") — placed on filename only',
    )!;
    const c = rankingCandidateFromParsed(
      parsed,
      "r0b07:shared\\David Bowie\\David Bowie - 1971 - Hunky Dory\\01 - Changes.flac",
    );
    expect(c).toMatchObject({
      title: "Changes",
      artist: "David Bowie",
      path: "shared\\David Bowie\\David Bowie - 1971 - Hunky Dory\\01 - Changes.flac",
      reasonKind: "tag-contradiction",
    });
  });

  it("skips score rejections close to the threshold (possible false negatives)", () => {
    const near = parseRejectionReason('Score 0.47 below threshold 0.50 (moderate) — tags: "A - B"')!;
    expect(rankingCandidateFromParsed(near, "u:Music\\A\\B.flac")).toBeNull();
  });

  it("keeps clear score misses", () => {
    const clear = parseRejectionReason('Score 0.20 below threshold 0.50 (moderate) — tags: "A - B"')!;
    expect(rankingCandidateFromParsed(clear, "u:Music\\A\\B.flac")).toMatchObject({
      title: "B",
      artist: "A",
      path: "Music\\A\\B.flac",
      reasonKind: "score",
    });
  });

  it("gives duration rejections a path-derived identity plus the real duration", () => {
    const parsed = parseRejectionReason(
      "Duration mismatch: 161.0s difference (expected 193s, got 354s)",
    )!;
    expect(
      rankingCandidateFromParsed(parsed, "u:Music\\Some Artist\\Album\\03 - Song.flac"),
    ).toMatchObject({ title: "Song", durationMs: 354_000, reasonKind: "duration" });
  });

  it("returns null without a path", () => {
    const parsed = parseRejectionReason(
      'Tag contradiction: file tags name a different artist (tags: "A - B")',
    )!;
    expect(rankingCandidateFromParsed(parsed, "user:")).toBeNull();
  });
});

describe("evalCorpus search-time ranking replay (bg80)", () => {
  const expected = JSON.stringify({ title: "Changes", artist: "SAARLOOS", durationMs: 200_000 });
  const label = (id: string, candidate: object, context = "soulseek") => ({
    id,
    label: "false_positive" as const,
    context,
    expected,
    candidate: JSON.stringify(candidate),
  });

  it("scores the path, not the tag identity: an artist-unknown file in a folder mentioning the artist still fools ranking", () => {
    const report = evalCorpus([
      label("evidence", {
        title: "Changes",
        artist: "David Bowie",
        path: "@@x\\Covers of Saarloos\\CD1\\01 - Changes.flac",
      }),
    ]);
    expect(report.falsePositives.fooled.map((o) => o.id)).toEqual(["evidence"]);
    expect(report.falsePositives.fooled[0].threshold).toBe(0);
  });

  it("counts an artist-less path with no artist evidence as fixed (bg79)", () => {
    const report = evalCorpus([
      label("artistless", { title: "Changes", artist: "David Bowie", path: "@@x\\Music\\01 - Changes.flac" }),
    ]);
    expect(report.falsePositives.fixed).toBe(1);
  });

  it("flags a verified-good file ranking would no longer keep as regressed", () => {
    const good = (id: string, path: string) => ({
      id,
      label: "confirmed_good" as const,
      context: "soulseek",
      expected,
      candidate: JSON.stringify({ title: "Changes", artist: "SAARLOOS", path }),
    });
    const report = evalCorpus([
      good("kept", "Music\\SAARLOOS\\Album\\01 - Changes.flac"),
      good("lost", "Music\\Compilation 2020\\01 - Changes.flac"),
    ]);
    expect(report.confirmedGood.regressed.map((o) => o.id)).toEqual(["lost"]);
  });

  it("counts a path whose every candidate names a different artist as fixed", () => {
    const report = evalCorpus([
      label("wrong-artist", {
        title: "Changes",
        artist: "David Bowie",
        path: "@@x\\David Bowie - Changes.flac",
      }),
    ]);
    expect(report.falsePositives.fixed).toBe(1);
    expect(report.falsePositives.fooled).toEqual([]);
  });

  it("leaves labels without a path on the stored-identity path", () => {
    const report = evalCorpus([
      label("no-path", { title: "Changes", artist: "David Bowie" }, "post-download"),
    ]);
    expect(report.falsePositives.fixed).toBe(1);
  });
});
