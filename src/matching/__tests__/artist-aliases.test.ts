import { describe, it, expect, afterEach } from "vitest";
import { normalizeArtist, setArtistAliases, getArtistAliases, artistTokens } from "../normalize.js";
import { FuzzyMatchStrategy } from "../fuzzy.js";

afterEach(() => setArtistAliases([]));

describe("artist aliases (bg84)", () => {
  it("rewrites an alias to its canonical artist, whole words only", () => {
    setArtistAliases([{ alias: "OMD", canonical: "Orchestral Manoeuvres In The Dark" }, { alias: "A3", canonical: "Alabama 3" }]);
    expect(normalizeArtist("OMD")).toBe(normalizeArtist("Orchestral Manoeuvres in the Dark"));
    expect(normalizeArtist("A3")).toBe("alabama 3");
    expect(normalizeArtist("A3 Sound System")).toBe("alabama 3 sound system");
    expect(normalizeArtist("BA3S")).toBe("ba3s");
  });

  it("applies inside collab credits", () => {
    setArtistAliases([{ alias: "Cansei De Ser Sexy", canonical: "CSS" }]);
    expect(artistTokens("Cansei De Ser Sexy, Diplo")).toEqual(["css", "diplo"]);
  });

  it("is off when the table is empty and ignores no-op rows", () => {
    expect(normalizeArtist("OMD")).toBe("omd");
    setArtistAliases([{ alias: "Blur", canonical: "blur" }]);
    expect(getArtistAliases()).toEqual([]);
  });

  it("lets the matcher accept a renamed artist", () => {
    const strategy = new FuzzyMatchStrategy({
      autoAcceptThreshold: 0.9, reviewThreshold: 0.7, context: "lexicon", artistRejectThreshold: 0.3,
    });
    const spotify = { artist: "Sananda Maitreya", title: "Dance Little Sister" };
    const tag = { artist: "Terence Trent D'Arby", title: "Dance Little Sister" };
    expect(strategy.match(spotify, [tag])).toEqual([]);
    setArtistAliases([{ alias: "Terence Trent D'Arby", canonical: "Sananda Maitreya" }]);
    expect(strategy.match(spotify, [tag])[0].score).toBeGreaterThanOrEqual(0.9);
  });
});
