import { describe, it, expect } from "vitest";
import { FuzzyMatchStrategy } from "../fuzzy.js";
import { pathHasArtistEvidence, rankPathCandidates } from "../filename-candidates.js";

const matcher = new FuzzyMatchStrategy({
  autoAcceptThreshold: 0.9,
  reviewThreshold: 0.7,
  context: "soulseek",
  artistRejectThreshold: 0.3,
});

describe("pathHasArtistEvidence (bg79)", () => {
  it("finds the artist in a folder name", () => {
    expect(pathHasArtistEvidence("@@x\\Music\\Madonna\\Hits\\16. Borderline.flac", "Madonna")).toBe(true);
  });

  it("finds any collaborator, ignoring case, accents and punctuation", () => {
    expect(
      pathHasArtistEvidence("music\\BEYONCE_(2013)\\07 - For The Time Being.flac", "Phonique, Beyoncé"),
    ).toBe(true);
  });

  it("is false when the path names nobody we expect", () => {
    expect(
      pathHasArtistEvidence("shared\\David Bowie\\David Bowie - 1971 - Hunky Dory\\01 - Changes.flac", "SAARLOOS"),
    ).toBe(false);
  });

  it("matches whole names only, not substrings of other words", () => {
    expect(pathHasArtistEvidence("Music\\Airplane Mode\\01 - Song.flac", "Air")).toBe(false);
    expect(pathHasArtistEvidence("Music\\Air\\01 - Song.flac", "Air")).toBe(true);
  });

  it("ignores the @@share prefix", () => {
    expect(pathHasArtistEvidence("@@air\\Music\\01 - Song.flac", "Air")).toBe(false);
  });

  it("treats an unknown expected artist as nothing to contradict", () => {
    expect(pathHasArtistEvidence("Music\\01 - Song.flac", "")).toBe(true);
  });
});

describe("rankPathCandidates (bg79)", () => {
  const expected = { title: "Changes", artist: "SAARLOOS", durationMs: 200_000 };

  it("rejects a same-titled song whose folders name a different artist", () => {
    expect(
      rankPathCandidates(matcher, expected, "shared\\David Bowie\\David Bowie - 1971 - Hunky Dory\\01 - Changes.flac"),
    ).toEqual([]);
  });

  it("rejects an artist-less path with no artist evidence at all", () => {
    expect(rankPathCandidates(matcher, expected, "@@x\\Music\\01 - Changes.flac")).toEqual([]);
  });

  it("keeps an artist-confirmed candidate", () => {
    const r = rankPathCandidates(matcher, expected, "Music\\SAARLOOS - Changes.flac");
    expect(r.length).toBeGreaterThan(0);
    expect(r[0].breakdown?.artistUnknown).toBeFalsy();
  });

  it("keeps an artist-unknown candidate when the artist is elsewhere in the path", () => {
    const r = rankPathCandidates(
      matcher,
      expected,
      "Music\\Compilations\\Best of Saarloos and friends (2020)\\CD1\\01 - Changes.flac",
    );
    expect(r.length).toBeGreaterThan(0);
  });

  it("keeps collab and featuring credits", () => {
    const r = rankPathCandidates(
      matcher,
      { title: "Changes", artist: "SAARLOOS, Someone Else" },
      "Music\\Saarloos\\Album\\01 - Changes.flac",
    );
    expect(r.length).toBeGreaterThan(0);
  });

  it("returns best score first and applies the given duration", () => {
    const r = rankPathCandidates(matcher, expected, "Music\\SAARLOOS\\Album\\01 - Changes.flac", 200_000);
    expect(r[0].candidate.durationMs).toBe(200_000);
    for (let i = 1; i < r.length; i++) expect(r[i - 1].score).toBeGreaterThanOrEqual(r[i].score);
  });
});
