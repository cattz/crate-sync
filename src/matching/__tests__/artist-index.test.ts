import { describe, it, expect } from "vitest";
import { buildArtistTokenIndex, prefilterByArtistTokens } from "../artist-index.js";
import { FuzzyMatchStrategy } from "../fuzzy.js";
import type { TrackInfo } from "../../types/common.js";

const library: TrackInfo[] = [
  { title: "One More Time", artist: "Daft Punk", durationMs: 320_000 },
  { title: "Around the World", artist: "Daft Punk", durationMs: 428_000 },
  { title: "Titanium", artist: "David Guetta, Sia", durationMs: 245_000 },
  { title: "Chandelier", artist: "Sia", durationMs: 216_000 },
  { title: "Untagged Song", artist: "", durationMs: 180_000 },
  { title: "Strobe", artist: "deadmau5", durationMs: 634_000 },
];

describe("buildArtistTokenIndex / prefilterByArtistTokens", () => {
  const index = buildArtistTokenIndex(library);

  it("returns candidates sharing any artist token", () => {
    const subset = prefilterByArtistTokens(
      { title: "Cheap Thrills", artist: "Sia" },
      library,
      index,
    );
    expect(subset.map((t) => t.title).sort()).toEqual(["Chandelier", "Titanium"]);
  });

  it("multi-artist sources hit every member's bucket", () => {
    const subset = prefilterByArtistTokens(
      { title: "Something", artist: "deadmau5 & Daft Punk" },
      library,
      index,
    );
    expect(subset.map((t) => t.title).sort()).toEqual([
      "Around the World",
      "One More Time",
      "Strobe",
    ]);
  });

  it("returns empty for sources with no artist (caller must full-scan)", () => {
    expect(prefilterByArtistTokens({ title: "X", artist: "" }, library, index)).toEqual([]);
  });

  it("returns empty when no bucket matches (caller must full-scan)", () => {
    expect(
      prefilterByArtistTokens({ title: "X", artist: "Aphex Twin" }, library, index),
    ).toEqual([]);
  });

  it("fast path + full-scan fallback never drops a match the full scan finds", () => {
    // The contract the sync pipeline relies on: for every source, either the
    // pre-filtered subset already contains the full scan's best candidate,
    // or the caller falls back to a full scan — so the combined procedure
    // finds exactly what the full scan finds.
    const strategy = new FuzzyMatchStrategy({
      autoAcceptThreshold: 0.9,
      reviewThreshold: 0.7,
      context: "lexicon",
    });
    const sources: TrackInfo[] = [
      { title: "One More Time", artist: "Daft Punk", durationMs: 320_000 },
      { title: "Titanium", artist: "Sia & David Guetta", durationMs: 245_000 },
      // Fuzzy-only artist spelling: token filter misses, fallback must catch
      { title: "Strobe", artist: "deadmaus", durationMs: 634_000 },
      // No artist: filter returns empty, fallback must catch
      { title: "Untagged Song", artist: "", durationMs: 180_000 },
    ];

    for (const source of sources) {
      const full = strategy.match(source, library);
      const subset = prefilterByArtistTokens(source, library, index);
      let combined = subset.length > 0 ? strategy.match(source, subset) : [];
      if (combined.length === 0 || combined[0].confidence !== "high") {
        combined = strategy.match(source, library);
      }
      expect(combined[0]?.candidate.title).toBe(full[0]?.candidate.title);
      expect(combined[0]?.score).toBe(full[0]?.score);
    }
  });
});
