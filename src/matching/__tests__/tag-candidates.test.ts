import { describe, it, expect } from "vitest";
import { isPlaceholderArtist, placeholderInterpretations, isSoundalike, swappedInterpretation } from "../tag-candidates.js";
import { FuzzyMatchStrategy } from "../fuzzy.js";

describe("isPlaceholderArtist", () => {
  it.each(["Various", "Various Artists", "VA", "V/A", "(Unknown)", "Unknown Artist", "Intérprete desconocido", "Nuevo intérprete (1319)"])(
    "%s is a placeholder",
    (a) => expect(isPlaceholderArtist(a)).toBe(true),
  );
  it.each(["Vangelis", "Various Cruelties", "The Unknowns", "Blur"])("%s is a real artist", (a) =>
    expect(isPlaceholderArtist(a)).toBe(false),
  );
});

describe("placeholderInterpretations", () => {
  it("parses track number, artist and extension out of the title", () => {
    expect(placeholderInterpretations({ artist: "Various", title: "06 - Wham - Wake Me Up Before You Go Go.mp3" }))
      .toEqual([{ artist: "Wham", title: "Wake Me Up Before You Go Go" }]);
  });
  it("drops a track number between artist and title", () => {
    expect(placeholderInterpretations({ artist: "(Unknown)", title: "Nirvana - 04 - Rape me" }))
      .toEqual([{ artist: "Nirvana", title: "Rape me" }]);
  });
  it("reads an empty artist the same way", () => {
    expect(placeholderInterpretations({ artist: "", title: "shampoo - trouble" }))
      .toEqual([{ artist: "shampoo", title: "trouble" }]);
  });
  it("leaves real artists and dash-less titles alone", () => {
    expect(placeholderInterpretations({ artist: "Blur", title: "Song 2 - Live" })).toEqual([]);
    expect(placeholderInterpretations({ artist: "Various", title: "Kids In America" })).toEqual([]);
  });
});

describe("FuzzyMatchStrategy with placeholder tags (bg82)", () => {
  const strategy = new FuzzyMatchStrategy({
    autoAcceptThreshold: 0.9, reviewThreshold: 0.7, context: "lexicon", artistRejectThreshold: 0.3,
  });
  const spotify = { artist: "Wham!", title: "Wake Me Up Before You Go-Go" };

  it("matches the parsed reading and reports the original candidate", () => {
    const tag = { artist: "Various", title: "06 - Wham - Wake Me Up Before You Go Go.mp3" };
    const [r] = strategy.match(spotify, [tag]);
    expect(r.candidate).toBe(tag);
    expect(r.score).toBeGreaterThanOrEqual(0.7);
    expect(r.breakdown?.interpretation).toBe("parsed-title");
  });

  it("still rejects a placeholder tag naming another artist", () => {
    const tag = { artist: "VA", title: "Duran Duran - Wild Boys" };
    expect(strategy.match(spotify, [tag])).toEqual([]);
  });
});

describe("soundalike filter (bg85)", () => {
  const strategy = new FuzzyMatchStrategy({
    autoAcceptThreshold: 0.9, reviewThreshold: 0.7, context: "lexicon", artistRejectThreshold: 0.3,
  });
  const original = { artist: "Scissor Sisters", title: "Take Your Mama Out" };

  it.each([
    { artist: "AVID All Stars", title: "Take Your Mama Out (In The Style Of Scissor Sisters)" },
    { artist: "Scissor Sisters", title: "Take Your Mama Out - Karaoke Version" },
    { artist: "Hit The Button Karaoke", title: "Take Your Mama Out (Originally Performed by Scissor Sisters)" },
  ])("never offers $artist - $title for the original", (c) => {
    expect(isSoundalike(c)).toBe(true);
    expect(strategy.match(original, [c])).toEqual([]);
  });

  it("lets a karaoke source resolve to the original recording", () => {
    const karaoke = { artist: "Reyes De Cancion", title: "Take Your Mama Out (As Made Famous by Scissor Sisters)" };
    expect(isSoundalike(original)).toBe(false);
    expect(strategy.match(karaoke, [{ ...karaoke }])).toHaveLength(1);
  });
});

describe("swapped artist/title (bg83)", () => {
  const strategy = new FuzzyMatchStrategy({
    autoAcceptThreshold: 0.9, reviewThreshold: 0.7, context: "lexicon", artistRejectThreshold: 0.3,
  });
  const blur = { artist: "Blur", title: "Charmless Man" };

  it("offers the swap only when both fields cross over", () => {
    expect(swappedInterpretation(blur, { artist: "Charmless man", title: "Blur" }))
      .toEqual({ artist: "Blur", title: "Charmless man" });
    expect(swappedInterpretation(blur, { artist: "Oasis", title: "Supersonic" })).toBeNull();
    expect(swappedInterpretation(blur, { artist: "Various", title: "Blur" })).toBeNull();
  });

  it("matches an inverted tag and marks the reading", () => {
    const tag = { artist: "Charmless man", title: "Blur" };
    const [r] = strategy.match(blur, [tag]);
    expect(r.candidate).toBe(tag);
    expect(r.score).toBeGreaterThanOrEqual(0.7);
    expect(r.breakdown?.interpretation).toBe("swapped");
  });

  it("ignores a swap that only half matches", () => {
    // artist side crosses over, title side is a different song by the same band
    const tag = { artist: "Charmless", title: "Blur Live At Wembley" };
    const res = strategy.match(blur, [tag]);
    expect(res.every((r) => r.breakdown?.interpretation !== "swapped")).toBe(true);
  });
});
