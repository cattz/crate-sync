import { describe, it, expect } from "vitest";
import {
  normalizeUnicode,
  normalizeBase,
  normalizeArtist,
  artistTokens,
  removeStopwords,
  stripRemixSuffix,
  stripVersionDescriptors,
  normalizeTitle,
} from "../normalize.js";

describe("normalizeUnicode", () => {
  it("strips diacritics", () => {
    expect(normalizeUnicode("Beyoncé")).toBe("Beyonce");
    expect(normalizeUnicode("Sigur Rós")).toBe("Sigur Ros");
    expect(normalizeUnicode("Möterhead")).toBe("Moterhead");
  });

  it("leaves plain ASCII unchanged", () => {
    expect(normalizeUnicode("Queen")).toBe("Queen");
  });
});

describe("normalizeBase", () => {
  it("lowercases and strips punctuation", () => {
    expect(normalizeBase("Don't Stop Me Now!")).toBe("dont stop me now");
  });

  it("collapses whitespace", () => {
    expect(normalizeBase("  hello   world  ")).toBe("hello world");
  });

  it("handles diacritics", () => {
    expect(normalizeBase("Beyoncé")).toBe("beyonce");
  });
});

describe("normalizeArtist", () => {
  it('strips leading "the"', () => {
    expect(normalizeArtist("The Smiths")).toBe("smiths");
    expect(normalizeArtist("The The")).toBe("the"); // only strips leading "the "
  });

  it('replaces "&" with "and"', () => {
    expect(normalizeArtist("Simon & Garfunkel")).toBe("simon and garfunkel");
  });

  it("combines all normalizations", () => {
    expect(normalizeArtist("The Beastié Boys & Friends")).toBe(
      "beastie boys and friends",
    );
  });

  it("collapses single-char sequences (E.T.A., M.I.A.)", () => {
    expect(normalizeArtist("E.T.A.")).toBe("eta");
    expect(normalizeArtist("E T A")).toBe("eta");
    expect(normalizeArtist("ETA")).toBe("eta");
    expect(normalizeArtist("M.I.A.")).toBe("mia");
    expect(normalizeArtist("M I A")).toBe("mia");
  });

  it("handles punctuation variants (BLOND:ISH, AC/DC)", () => {
    expect(normalizeArtist("BLOND:ISH")).toBe("blondish");
    expect(normalizeArtist("Blond-Ish")).toBe("blondish");
    expect(normalizeArtist("Blondish")).toBe("blondish");
    expect(normalizeArtist("AC/DC")).toBe("acdc");
    expect(normalizeArtist("ACDC")).toBe("acdc");
  });

  it("preserves multi-char words with spaces", () => {
    expect(normalizeArtist("DJ Shadow")).toBe("dj shadow");
    expect(normalizeArtist("Bonobo")).toBe("bonobo");
  });
});

describe("removeStopwords", () => {
  it("removes common stopwords", () => {
    const words = new Set(["the", "sound", "of", "music"]);
    const result = removeStopwords(words);
    expect(result).toEqual(new Set(["sound", "music"]));
  });

  it("returns original set if all words are stopwords", () => {
    const words = new Set(["the", "a", "of"]);
    const result = removeStopwords(words);
    expect(result).toEqual(words);
  });
});

describe("stripRemixSuffix", () => {
  it('strips " - Remix" suffix', () => {
    expect(stripRemixSuffix("Blue Monday - 2023 Remix")).toBe("Blue Monday");
  });

  it("strips parenthesized remix info", () => {
    expect(stripRemixSuffix("Blue Monday (Radio Edit)")).toBe("Blue Monday");
  });

  it("strips remastered suffix", () => {
    expect(stripRemixSuffix("Heroes - 2017 Remastered")).toBe("Heroes");
  });

  it("leaves non-remix titles unchanged", () => {
    expect(stripRemixSuffix("Blue Monday")).toBe("Blue Monday");
    expect(stripRemixSuffix("Blue Monday - Part 2")).toBe(
      "Blue Monday - Part 2",
    );
  });

  it("handles parenthesized non-remix info", () => {
    expect(stripRemixSuffix("Yesterday (From the Album Help)")).toBe(
      "Yesterday (From the Album Help)",
    );
  });
});

describe("normalizeTitle", () => {
  it("strips parenthetical content", () => {
    expect(normalizeTitle("Feels This Good (TMU Intro) (Clean)")).toBe(
      "Feels This Good",
    );
  });

  it("strips bracket content", () => {
    expect(normalizeTitle("Track Name [Radio Edit]")).toBe("Track Name");
  });

  it("strips trailing key/BPM patterns", () => {
    expect(normalizeTitle("Track Name 4A 107")).toBe("Track Name");
  });

  it("strips feat. credits", () => {
    expect(normalizeTitle("Song feat. Artist")).toBe("Song");
  });

  it("strips ft. credits", () => {
    expect(normalizeTitle("Song ft. Another Artist")).toBe("Song");
  });

  it("preserves title when nothing to strip", () => {
    expect(normalizeTitle("Just a Normal Title")).toBe("Just a Normal Title");
  });

  it("returns original if everything would be stripped", () => {
    // A title that is entirely parenthetical — fallback to original
    expect(normalizeTitle("(Intro)")).toBe("(Intro)");
  });
});

describe("stripVersionDescriptors (bg56)", () => {
  it("removes descriptor phrases in trailing position", () => {
    expect(stripVersionDescriptors("Song Radio Edit")).toBe("Song");
    expect(stripVersionDescriptors("Song - Extended Mix")).toBe("Song");
    expect(stripVersionDescriptors("Song (Club Mix)")).toBe("Song");
  });

  it("removes descriptor phrases mid-string", () => {
    expect(stripVersionDescriptors("Song Remix 2020")).toBe("Song 2020");
    expect(stripVersionDescriptors("Song Official Video HD")).toBe("Song HD");
  });

  it("removes DJ-pool descriptors", () => {
    expect(stripVersionDescriptors("Song (Quick Hit Clean)")).toBe("Song");
    expect(stripVersionDescriptors("Song CK Cut")).toBe("Song");
    expect(stripVersionDescriptors("Song Redrum")).toBe("Song");
    expect(stripVersionDescriptors("Song Xtendamix")).toBe("Song");
    expect(stripVersionDescriptors("Song (Dirty Intro)")).toBe("Song");
  });

  it("unifies bracket styles so [Radio Edit] behaves like (Radio Edit)", () => {
    expect(stripVersionDescriptors("Song [Radio Edit]")).toBe(
      stripVersionDescriptors("Song (Radio Edit)"),
    );
    expect(stripVersionDescriptors("Song {Remix}")).toBe(
      stripVersionDescriptors("Song (Remix)"),
    );
  });

  it("removes trailing remaster and edition suffixes", () => {
    expect(stripVersionDescriptors("Song - 2011 Remaster")).toBe("Song");
    expect(stripVersionDescriptors("Song - Remastered 2009")).toBe("Song");
    expect(stripVersionDescriptors("Album Track - Deluxe Edition")).toBe("Album Track");
    expect(stripVersionDescriptors("Song - 25th Anniversary Edition")).toBe("Song");
  });

  it("keeps titles that legitimately contain no descriptors", () => {
    expect(stripVersionDescriptors("Weapon of Choice")).toBe("Weapon of Choice");
    // "Mix" alone is not in the phrase list — only qualified mixes are
    expect(stripVersionDescriptors("Into the Mix")).toBe("Into the Mix");
  });

  it("falls back to the original when everything would be stripped", () => {
    expect(stripVersionDescriptors("Acapella")).toBe("Acapella");
  });
});

describe("artistTokens (bg56)", () => {
  it("splits on all separators and sorts", () => {
    expect(artistTokens("Artist A, Artist B & Artist C")).toEqual([
      "artist a",
      "artist b",
      "artist c",
    ]);
  });

  it("reordered credits produce identical token sets", () => {
    expect(artistTokens("David Guetta, Sia")).toEqual(artistTokens("Sia & David Guetta"));
  });

  it("splits feat./ft./featuring/vs./slash credits", () => {
    expect(artistTokens("Artist feat. Guest")).toEqual(["artist", "guest"]);
    expect(artistTokens("Artist ft Guest")).toEqual(["artist", "guest"]);
    expect(artistTokens("Artist featuring Guest")).toEqual(["artist", "guest"]);
    expect(artistTokens("Artist vs. Guest")).toEqual(["artist", "guest"]);
    expect(artistTokens("Artist / Guest")).toEqual(["artist", "guest"]);
  });

  it("splits case-sensitive ' X ' collabs but never 'X Ambassadors'", () => {
    expect(artistTokens("Charli XCX X Yaeji")).toEqual(["charli xcx", "yaeji"]);
    expect(artistTokens("X Ambassadors")).toEqual(["x ambassadors"]);
  });

  it("strips DJ/MC honorifics per token", () => {
    expect(artistTokens("DJ Snake")).toEqual(["snake"]);
    expect(artistTokens("MC Hammer & DJ Shadow")).toEqual(["hammer", "shadow"]);
  });

  it("keeps single-char collapse and diacritic stripping per token", () => {
    expect(artistTokens("Róisín Murphy, E.T.A.")).toEqual(["eta", "roisin murphy"]);
  });

  it("returns empty for empty input", () => {
    expect(artistTokens("")).toEqual([]);
  });
});
