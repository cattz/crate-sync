import { describe, it, expect } from "vitest";
import { pickRepairCandidate, repairQuery, repairReadings } from "../repair-match.js";
import type { SpotifyTrack } from "../../types/spotify.js";

const sp = (artist: string, title: string, seconds: number, extra: Partial<SpotifyTrack> = {}): SpotifyTrack => ({
  id: `${artist}-${title}`, uri: `spotify:track:${artist}-${title}`, artist, artists: [artist],
  title, album: "", durationMs: seconds * 1000, ...extra,
});

/** Best verdict over all readings, as the service does with one shared result list. */
function verdict(artist: string, title: string, seconds: number, ...candidates: SpotifyTrack[]) {
  const found = repairReadings({ artist, title, durationMs: seconds * 1000 })
    .map((r) => pickRepairCandidate(r, candidates))
    .filter((c) => c !== null);
  return found.find((c) => c.verdict === "match") ?? found[0] ?? null;
}

describe("pickRepairCandidate", () => {
  // Real wrong picks of the old rule (title OR artist was enough)
  it("rejects the right title by another artist", () => {
    expect(verdict("Peter, Bjorn & John", "Downtown", 206, sp("Petula Clark", "Downtown", 185))).toBeNull();
  });
  it("rejects another song by the right artist", () => {
    expect(verdict("The Enemy", "This Song", 230, sp("The Enemy", "We'll Live and Die in These Towns", 200))).toBeNull();
  });

  it.each([
    ["Alan Braxe & Fred Falke", "Most Wanted", sp("Alan Braxe, Fred Falke", "Most Wanted", 205)],
    ["Moloko", "Moloko - Sing It Back", sp("Moloko", "Sing It Back", 200)],
    ["Various", "04 - Bananarama - Venus", sp("Bananarama", "Venus", 200)],
    ["Various", "06 - Wham - Wake Me Up Before You Go Go.mp3", sp("Wham!", "Wake Me Up Before You Go-Go", 200)],
    ["(Unknown)", "03 Huff & Herb - Feeling Good.mp3", sp("Huff & Herb", "Feeling Good", 200)],
    ["Beyonce Feat. Jay-Z", "Crazy In Love", sp("Beyoncé, JAŸ-Z", "Crazy In Love (feat. Jay-Z)", 200)],
    ["Goldfrapp", "01-goldfrapp-ooh_la_la-uf", sp("Goldfrapp", "Ooh La La", 200)],
    ["Madonna", "Papa don´t preach", sp("Madonna", "Papa Don't Preach", 205)],
    ["Hot Chip", "Over & Over", sp("Hot Chip", "Over and Over", 200)],
    ["Kraftwerk", "The Model", sp("Kraftwerk", "The Model - 2009 Remaster", 200)],
  ])("matches %s | %s", (artist, title, candidate) => {
    expect(verdict(artist, title, 200, candidate)?.verdict).toBe("match");
  });

  it("asks about a different version", () => {
    expect(verdict("Metronomy", "The Bay", 200, sp("Metronomy", "The Bay - Erol Alkan Remix", 203)))
      .toMatchObject({ verdict: "review", reasons: ["different version"] });
    expect(verdict("New Order", "Temptation", 200, sp("New Order", "Temptation - Live", 200))?.verdict).toBe("review");
  });
  it("asks about a different length, and accepts exactly 10 s", () => {
    expect(verdict("Justice", "D.A.N.C.E.", 200, sp("Justice", "D.A.N.C.E.", 234))?.reasons).toEqual(["length differs"]);
    expect(verdict("Justice", "D.A.N.C.E.", 200, sp("Justice", "D.A.N.C.E.", 210))?.verdict).toBe("match");
  });
  it("asks when the original has no length", () => {
    expect(verdict("Justice", "D.A.N.C.E.", 0, sp("Justice", "D.A.N.C.E.", 234))?.reasons).toEqual(["length unknown"]);
  });
  it("shows a renamed artist for review, only at the same length", () => {
    const c = sp("Sananda Maitreya", "Dance Little Sister", 234);
    expect(verdict("Terence Trent D'Arby", "Dance Little Sister", 234, c)?.reasons).toEqual(["different artist"]);
    expect(verdict("Terence Trent D'Arby", "Dance Little Sister", 240, c)).toBeNull();
  });
  it("ignores karaoke versions, local files and titles that normalize to nothing", () => {
    expect(verdict("Wham!", "Freedom", 200, sp("Wham!", "Freedom (Karaoke Version)", 200))).toBeNull();
    expect(verdict("Wham!", "Freedom", 200, sp("Wham!", "Freedom", 200, { uri: "spotify:local:x" }))).toBeNull();
    expect(pickRepairCandidate({ artist: "Band", title: "안녕", durationMs: 1000 }, [sp("Band", "하세요", 1)])).toBeNull();
  });
  it("prefers a match over a closer-length doubtful one", () => {
    const c = pickRepairCandidate({ artist: "A Band", title: "Song", durationMs: 200_000 },
      [sp("A Band", "Song - Live", 200), sp("A Band", "Song", 204)]);
    expect(c?.track.title).toBe("Song");
  });
});

describe("repairReadings", () => {
  it("gives nothing when no artist can be found", () => {
    expect(repairReadings({ artist: "Various Artists", title: "Track 03" })).toEqual([]);
    expect(repairReadings({ artist: "", title: "" })).toEqual([]);
  });
  it("searches with the first artist and no guests", () => {
    expect(repairQuery({ artist: "X-Press 2 Feat. Kurt Wagner", title: "Give It (feat. Kurt Wagner)" })).toBe("X-Press 2 Give It");
  });
});
