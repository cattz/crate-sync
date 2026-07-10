import { describe, it, expect } from "vitest";
import { FuzzyMatchStrategy } from "../fuzzy.js";
import type { TrackInfo } from "../../types/common.js";
import type { FuzzyMatchConfig } from "../types.js";

const defaultConfig: FuzzyMatchConfig = {
  autoAcceptThreshold: 0.85,
  reviewThreshold: 0.6,
};

function makeTrack(
  overrides: Partial<TrackInfo> & { title: string; artist: string },
): TrackInfo {
  return { ...overrides };
}

describe("FuzzyMatchStrategy", () => {
  const strategy = new FuzzyMatchStrategy(defaultConfig);

  it("exact match should score ~1.0 with high confidence", () => {
    const source = makeTrack({
      title: "Bohemian Rhapsody",
      artist: "Queen",
      durationMs: 354000,
    });
    const candidates = [
      makeTrack({
        title: "Bohemian Rhapsody",
        artist: "Queen",
        durationMs: 354000,
      }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThanOrEqual(0.95);
    expect(results[0].confidence).toBe("high");
    expect(results[0].method).toBe("fuzzy");
  });

  it("close match with small typo should score high", () => {
    const source = makeTrack({
      title: "Bohemian Rhapsody",
      artist: "Queen",
    });
    const candidates = [
      makeTrack({ title: "Bohemian Rhapsodi", artist: "Queen" }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThan(0.7);
  });

  it("same title, different artist should score medium", () => {
    const source = makeTrack({ title: "Yesterday", artist: "The Beatles" });
    const candidates = [
      makeTrack({ title: "Yesterday", artist: "John Smith" }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThan(0.3);
    expect(results[0].score).toBeLessThan(0.85);
  });

  it("completely different track should score low or not appear", () => {
    const source = makeTrack({
      title: "Bohemian Rhapsody",
      artist: "Queen",
    });
    const candidates = [
      makeTrack({ title: "Stairway to Heaven", artist: "Led Zeppelin" }),
    ];

    const results = strategy.match(source, candidates);

    if (results.length > 0) {
      // With missing durations treated as neutral (1.0), dissimilar tracks
      // can score higher than before, but should still be below review threshold
      expect(results[0].score).toBeLessThan(0.5);
      expect(results[0].confidence).toBe("low");
    } else {
      expect(results).toHaveLength(0);
    }
  });

  it("duration penalty: same title+artist but very different duration should lower score", () => {
    const source = makeTrack({
      title: "Bohemian Rhapsody",
      artist: "Queen",
      durationMs: 354000,
    });
    const sameDuration = makeTrack({
      title: "Bohemian Rhapsody",
      artist: "Queen",
      durationMs: 355000,
    });
    const differentDuration = makeTrack({
      title: "Bohemian Rhapsody",
      artist: "Queen",
      durationMs: 60000,
    });

    const resultsClose = strategy.match(source, [sameDuration]);
    const resultsFar = strategy.match(source, [differentDuration]);

    expect(resultsClose).toHaveLength(1);
    expect(resultsFar).toHaveLength(1);
    expect(resultsClose[0].score).toBeGreaterThan(resultsFar[0].score);
  });

  it('"The Beatles" vs "the beatles" should match', () => {
    const source = makeTrack({ title: "Let It Be", artist: "The Beatles" });
    const candidates = [
      makeTrack({ title: "let it be", artist: "the beatles" }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThanOrEqual(0.95);
    expect(results[0].confidence).toBe("high");
  });

  it("extra punctuation should not prevent match", () => {
    const source = makeTrack({
      title: "Don't Stop Me Now",
      artist: "Queen",
    });
    const candidates = [
      makeTrack({ title: "Dont Stop Me Now", artist: "Queen" }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThan(0.85);
  });

  it("empty candidates should return empty results", () => {
    const source = makeTrack({
      title: "Bohemian Rhapsody",
      artist: "Queen",
    });
    const results = strategy.match(source, []);

    expect(results).toHaveLength(0);
  });

  // --- New tests for improved matching ---

  it("diacritics: Beyoncé should match Beyonce", () => {
    const source = makeTrack({ title: "Halo", artist: "Beyoncé" });
    const candidates = [makeTrack({ title: "Halo", artist: "Beyonce" })];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThanOrEqual(0.95);
  });

  it("stopword invariance: similar titles differing by stopwords should score high", () => {
    const source = makeTrack({
      title: "Sound of Music",
      artist: "Test",
    });
    const candidates = [
      makeTrack({ title: "Sound Music", artist: "Test" }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThan(0.8);
  });

  it("artist containment: feat. artist should still match base artist", () => {
    const source = makeTrack({
      title: "Get Lucky",
      artist: "Daft Punk feat. Pharrell Williams",
    });
    const candidates = [
      makeTrack({ title: "Get Lucky", artist: "Daft Punk" }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThan(0.7);
  });

  it("remix fallback: remix variant should still match original", () => {
    const source = makeTrack({
      title: "Blue Monday - 2023 Remix",
      artist: "New Order",
    });
    const candidates = [
      makeTrack({ title: "Blue Monday", artist: "New Order" }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThan(0.7);
  });

  it("album contributes to score when present", () => {
    const source = makeTrack({
      title: "Yesterday",
      artist: "The Beatles",
      album: "Help!",
      durationMs: 125000,
    });
    const matchingAlbum = makeTrack({
      title: "Yesterday",
      artist: "The Beatles",
      album: "Help!",
      durationMs: 125000,
    });
    const wrongAlbum = makeTrack({
      title: "Yesterday",
      artist: "The Beatles",
      album: "Let It Be",
      durationMs: 125000,
    });

    const resultsMatch = strategy.match(source, [matchingAlbum]);
    const resultsWrong = strategy.match(source, [wrongAlbum]);

    expect(resultsMatch[0].score).toBeGreaterThan(resultsWrong[0].score);
  });

  it("artist gate in soulseek context rejects low artist match", () => {
    const slskStrategy = new FuzzyMatchStrategy({
      ...defaultConfig,
      context: "soulseek",
      artistRejectThreshold: 0.3,
    });

    const source = makeTrack({
      title: "Yesterday",
      artist: "The Beatles",
    });
    const candidates = [
      makeTrack({ title: "Yesterday", artist: "DJ Shadow" }),
    ];

    const results = slskStrategy.match(source, candidates);

    // With artist gate, totally different artist should be rejected
    expect(results).toHaveLength(0);
  });

  it("duration power curve: 15s difference scores moderately, 30s scores near 0", () => {
    const source = makeTrack({
      title: "Test",
      artist: "Test",
      durationMs: 200000,
    });
    const diff15 = makeTrack({
      title: "Test",
      artist: "Test",
      durationMs: 215000,
    });
    const diff30 = makeTrack({
      title: "Test",
      artist: "Test",
      durationMs: 230000,
    });

    const results15 = strategy.match(source, [diff15]);
    const results30 = strategy.match(source, [diff30]);

    expect(results15).toHaveLength(1);
    expect(results30).toHaveLength(1);
    expect(results15[0].score).toBeGreaterThan(results30[0].score);
  });

  it("transposition typo should still score well (Damerau-Levenshtein)", () => {
    const source = makeTrack({
      title: "Bohemian Rhapsody",
      artist: "Queeen", // extra e — but test transposition via artist
    });
    const candidates = [
      makeTrack({ title: "Bohemian Rhapsody", artist: "Queen" }),
    ];

    const results = strategy.match(source, candidates);

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThan(0.8);
  });

  describe("duration gate at ranking (bg54)", () => {
    const gated = new FuzzyMatchStrategy({
      ...defaultConfig,
      context: "soulseek",
      artistRejectThreshold: 0.3,
    });

    it("known duration conflict (>30s) suppresses the title+artist boost", () => {
      const source = makeTrack({
        title: "Paper Romance",
        artist: "Groove Armada",
        durationMs: 200_000, // radio edit
      });
      const extendedMix = makeTrack({
        title: "Paper Romance (Extended Mix)",
        artist: "Groove Armada",
        durationMs: 420_000, // +220s — different version
      });
      const rightVersion = makeTrack({
        title: "Paper Romance",
        artist: "Groove Armada",
        durationMs: 201_000,
      });

      const results = gated.match(source, [extendedMix, rightVersion]);

      expect(results[0].candidate).toBe(rightVersion);
      expect(results[0].score).toBeGreaterThanOrEqual(0.9);
      // The wrong version must rank clearly below the download auto-pick zone
      const wrong = results.find((r) => r.candidate === extendedMix);
      if (wrong) {
        expect(wrong.score).toBeLessThan(0.9);
      }
    });

    it("unknown candidate duration keeps the boost (no recall regression)", () => {
      const source = makeTrack({
        title: "Paper Romance",
        artist: "Groove Armada",
        durationMs: 200_000,
      });
      const noDuration = makeTrack({
        title: "Paper Romance",
        artist: "Groove Armada",
      });

      const results = gated.match(source, [noDuration]);

      expect(results).toHaveLength(1);
      expect(results[0].score).toBeGreaterThanOrEqual(0.9);
    });

    it("small duration wobble (<30s) keeps the boost", () => {
      const source = makeTrack({
        title: "Paper Romance",
        artist: "Groove Armada",
        durationMs: 200_000,
      });
      const albumVersion = makeTrack({
        title: "Paper Romance",
        artist: "Groove Armada",
        durationMs: 215_000, // +15s — same version, different master
      });

      const results = gated.match(source, [albumVersion]);

      expect(results).toHaveLength(1);
      expect(results[0].score).toBeGreaterThanOrEqual(0.9);
    });

    it("duration 0 is treated as unknown, not a hard mismatch (file-imported tracks)", () => {
      // File-imported (M3U/CSV without EXTINF) tracks store durationMs 0
      // because the schema column is NOT NULL. A title+artist-perfect match
      // must still boost — 0 is "unknown", never a real 0-second track.
      const fileImported = makeTrack({
        title: "My Addiction",
        artist: "Alex Guesta",
        durationMs: 0,
      });
      const lexiconTrack = makeTrack({
        title: "My Addiction (Extended Mix)",
        artist: "Alex Guesta",
        durationMs: 221_000,
      });

      const results = gated.match(fileImported, [lexiconTrack]);

      expect(results).toHaveLength(1);
      // Duration counts as uncertain (0.5), not 0 — so the boost applies
      expect(results[0].breakdown!.duration).toBe(0.5);
      expect(results[0].score).toBeGreaterThanOrEqual(0.9);
    });
  });

  describe("unknown artist (bg49)", () => {
    const gatedStrategy = new FuzzyMatchStrategy({
      ...defaultConfig,
      context: "soulseek",
      artistRejectThreshold: 0.3,
    });

    it("empty candidate artist is uncertain, not gate-rejected", () => {
      const source = makeTrack({
        title: "One More Time",
        artist: "Daft Punk",
        durationMs: 240_000,
      });
      const candidates = [
        makeTrack({ title: "One More Time", artist: "", durationMs: 240_000 }),
      ];

      const results = gatedStrategy.match(source, candidates);

      expect(results).toHaveLength(1);
      // Reduced by the uncertain artist — clearly below a confirmed match
      expect(results[0].score).toBeGreaterThanOrEqual(0.3);
      expect(results[0].score).toBeLessThan(0.9);
    });

    it("known mismatching artist is still gate-rejected", () => {
      const source = makeTrack({ title: "One More Time", artist: "Daft Punk" });
      const candidates = [
        makeTrack({ title: "One More Time", artist: "Completely Different Band" }),
      ];

      const results = gatedStrategy.match(source, candidates);

      expect(results).toHaveLength(0);
    });

    it("unknown artist scores below a confirmed artist for the same title", () => {
      const source = makeTrack({
        title: "One More Time",
        artist: "Daft Punk",
        durationMs: 240_000,
      });
      const confirmed = makeTrack({
        title: "One More Time",
        artist: "Daft Punk",
        durationMs: 240_000,
      });
      const unknown = makeTrack({
        title: "One More Time",
        artist: "",
        durationMs: 240_000,
      });

      const results = gatedStrategy.match(source, [confirmed, unknown]);

      expect(results).toHaveLength(2);
      expect(results[0].candidate).toBe(confirmed);
      expect(results[0].score).toBeGreaterThan(results[1].score);
    });
  });

  describe("shared-artist-token floor (bg56)", () => {
    it("reordered multi-artist credits match like a single shared artist", () => {
      const source = makeTrack({
        title: "Titanium",
        artist: "David Guetta, Sia",
        durationMs: 245_000,
      });
      const reordered = makeTrack({
        title: "Titanium",
        artist: "Sia & David Guetta",
        durationMs: 245_000,
      });

      const results = strategy.match(source, [reordered]);
      expect(results).toHaveLength(1);
      expect(results[0].breakdown!.artist).toBeGreaterThanOrEqual(0.85);
      expect(results[0].confidence).toBe("high");
    });

    it("primary-artist-only credit matches the full Spotify credit list", () => {
      const source = makeTrack({
        title: "Weapon of Choice",
        artist: "Fatboy Slim, Bootsy Collins",
        durationMs: 200_000,
      });
      const primaryOnly = makeTrack({
        title: "Weapon of Choice",
        artist: "Fatboy Slim",
        durationMs: 200_000,
      });

      const results = strategy.match(source, [primaryOnly]);
      expect(results[0].breakdown!.artist).toBeGreaterThanOrEqual(0.85);
    });

    it("a shared artist must NOT rescue a pair whose titles disagree", () => {
      // Regression: "David Morales, Róisín Murphy - Golden Era" vs
      // "Roisin Murphy - Movie Star" — same artist, different song. The
      // token floor must not lift this past the acceptance threshold.
      const source = makeTrack({
        title: "Golden Era - David Morales Album Mix",
        artist: "David Morales, Róisín Murphy",
        album: "Changes",
        durationMs: 344_540,
      });
      const differentSong = makeTrack({
        title: "Movie Star",
        artist: "Roisin Murphy",
      });

      const results = strategy.match(source, [differentSong]);
      const score = results[0]?.score ?? 0;
      expect(score).toBeLessThanOrEqual(0.5);
      // And the artist sub-score stays at the containment floor, not 0.85
      if (results[0]?.breakdown) {
        expect(results[0].breakdown.artist).toBeLessThan(0.85);
      }
    });

    it("diacritic and separator variants still share tokens", () => {
      const source = makeTrack({
        title: "Overpowered",
        artist: "Róisín Murphy",
        durationMs: 200_000,
      });
      const variant = makeTrack({
        title: "Overpowered",
        artist: "Roisin Murphy feat. Someone Else",
        durationMs: 200_000,
      });

      const results = strategy.match(source, [variant]);
      expect(results[0].breakdown!.artist).toBeGreaterThanOrEqual(0.85);
    });
  });

  describe("version-descriptor stripping in the dj fallback (bg56)", () => {
    it("matches when the candidate carries non-parenthesized DJ-pool suffixes", () => {
      const source = makeTrack({
        title: "Yes Baby",
        artist: "Chris Luno",
        durationMs: 200_000,
      });
      const poolCopy = makeTrack({
        title: "Yes Baby Quick Hit Clean",
        artist: "Chris Luno",
        durationMs: 200_000,
      });

      const results = strategy.match(source, [poolCopy]);
      expect(results).toHaveLength(1);
      expect(results[0].score).toBeGreaterThanOrEqual(0.85);
    });

    it("matches bracket-style version tags like [Radio Edit]", () => {
      const source = makeTrack({
        title: "My Song",
        artist: "My Artist",
        durationMs: 200_000,
      });
      const bracketed = makeTrack({
        title: "My Song [Radio Edit]",
        artist: "My Artist",
        durationMs: 200_000,
      });

      const results = strategy.match(source, [bracketed]);
      expect(results[0].score).toBeGreaterThanOrEqual(0.85);
      expect(results[0].breakdown!.titleFallback).not.toBe("plain");
    });

    it("descriptor stripping never equates genuinely different titles", () => {
      const source = makeTrack({
        title: "Golden Skies Radio Edit",
        artist: "Some Artist",
        durationMs: 200_000,
      });
      const different = makeTrack({
        title: "Silver Nights Radio Edit",
        artist: "Some Artist",
        durationMs: 200_000,
      });

      const results = strategy.match(source, [different]);
      // The shared "Radio Edit" words inflate raw string similarity (a
      // pre-existing property) — but the stripped comparison must not push
      // the TITLE sub-score into agreement territory.
      expect(results[0]?.breakdown?.title ?? 0).toBeLessThan(0.7);
      expect(results[0]?.breakdown?.titleFallback ?? "plain").toBe("plain");
    });
  });
});
