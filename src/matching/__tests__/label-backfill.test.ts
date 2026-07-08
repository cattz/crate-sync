import { describe, it, expect } from "vitest";
import {
  parseRejectionReason,
  candidateFromParsed,
} from "../label-backfill.js";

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
