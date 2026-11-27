import { describe, it, expect } from "vitest";
import { isPlaceholderArtist, placeholderInterpretations } from "../tag-candidates.js";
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
