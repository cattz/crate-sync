import { describe, expect, it } from "vitest";
import type { PNode } from "../playlist-plan.ts";
import { applyRunningCopies, planRunningCopies, runningFolder, type CratePlaylist, type LexiconPort } from "../running-plan.ts";

const folder = (id: string, name: string, parentId: string | null): PNode => ({ id, name, type: "1", parentId, trackCount: null });
const list = (id: string, name: string, parentId: string, trackCount: number): PNode => ({ id, name, type: "2", parentId, trackCount });
const crate = (id: string, name: string, songs: string[][], lexiconPlaylistId: string | null = null, songIds = songs.map((_, i) => `s${i}`)): CratePlaylist => ({ id, name, songs, songIds, lexiconPlaylistId });

const NODES = [folder("1", "ROOT", null), folder("30", "Spotify", "1"), folder("31", "DJP", "30"), folder("32", "Genre", "31"), list("66", "DJP/25/Genre/DF/Indie", "32", 3)];
const CRATE = [
  crate("run", "DJP/Indie/DF", [["a"], [], ["gone", "b"], ["a"]]),
  crate("jazz", "DJP/Jazz", [["c"]]),
  crate("old", "DJP/Archive/25/Indie/DF", [["a"]], "66"),
];
const LIVE = new Set(["a", "b", "c", "hand"]);
const NAMES = ["DJP/Indie/DF", "DJP/Jazz"];

/** In-memory Lexicon; has no way to delete or replace, like the port. */
function fake(nodes: PNode[], tracks: Record<string, string[]> = {}) {
  const tree = nodes.map((n) => ({ ...n }));
  const t = new Map(Object.entries(tracks));
  let next = 500;
  const calls: string[] = [];
  const port: LexiconPort = {
    async createNode(name, type, parentId) {
      const id = String(next++);
      calls.push(`create ${name}`);
      tree.push({ id, name, type, parentId, trackCount: type === "2" ? 0 : null });
      return id;
    },
    async move(id, parentId) { calls.push(`move ${id}`); tree.find((n) => n.id === id)!.parentId = parentId; },
    async addTracks(id, ids) { calls.push(`add ${id}`); t.set(id, [...(t.get(id) ?? []), ...ids]); },
    async getTrackIds(id) { return t.get(id) ?? []; },
  };
  const live = () => tree.map((n) => (n.type === "2" ? { ...n, trackCount: (t.get(n.id) ?? []).length } : n));
  return { port, tree, tracks: t, calls, live };
}

describe("planRunningCopies", () => {
  it("places lists by their name", () => {
    expect(runningFolder("DJP/Indie/SL")).toEqual(["Spotify", "DJP", "Indie"]);
    expect(runningFolder("DJP/Jazz")).toEqual(["Spotify", "DJP"]);
  });

  it("skips songs with no live match and adds a shared track once, in order", () => {
    const p = planRunningCopies(CRATE, NODES, LIVE, NAMES);
    expect(p.refused).toEqual([]);
    expect(p.copies[0]).toMatchObject({ name: "DJP/Indie/DF", trackIds: ["a", "b"], songs: 4, existingId: null });
    expect(p.moves).toEqual([expect.objectContaining({ op: "move", id: "66", to: "Spotify / DJP / Archive / DJP/25/Genre/DF/Indie" })]);
  });

  it("refuses a name Lexicon already has, a missing or doubled list, and one with no matches", () => {
    const taken = planRunningCopies(CRATE, [...NODES, list("9", "DJP/Jazz", "1", 5)], LIVE, NAMES);
    expect(taken.refused).toEqual([expect.stringMatching(/DJP\/Jazz: Lexicon already has/)]);
    expect(planRunningCopies(CRATE, NODES, LIVE, ["DJP/Nope"]).refused[0]).toMatch(/0 crate-sync playlists/);
    expect(planRunningCopies([...CRATE, crate("x", "DJP/Jazz", [["c"]])], NODES, LIVE, NAMES).refused[0]).toMatch(/2 crate-sync/);
    expect(planRunningCopies([crate("e", "DJP/Jazz", [[], ["gone"]])], NODES, LIVE, ["DJP/Jazz"]).refused[0]).toMatch(/no song/);
  });

  it("refuses links to something that is gone or not a playlist", () => {
    const p = planRunningCopies([CRATE[0], crate("j", "DJP/Jazz", [["c"]], "32"), crate("o", "DJP/Archive/24/X", [["a"]], "999")], NODES, LIVE, NAMES);
    expect(p.refused).toEqual([expect.stringMatching(/^DJP\/Jazz: linked to #32/), expect.stringMatching(/Archive\/24\/X: linked to #999/)]);
    expect(p.moves).toEqual([]);
  });

  it("leaves an old copy in place until a running list with all its songs has a copy", () => {
    const chill = (songIds: string[]) => crate("chill", "DJP/Archive/26/Chill", [["a"]], "66", songIds);
    for (const ids of [["other"], ["s0", "other"], []]) {
      const p = planRunningCopies([CRATE[0], CRATE[1], chill(ids)], NODES, LIVE, NAMES);
      expect(p).toMatchObject({ moves: [], waiting: ["DJP/Archive/26/Chill"], refused: [] });
    }
  });

  it("leaves a list that already has a filled copy alone", () => {
    const p = planRunningCopies([crate("j", "DJP/Jazz", [["c"]], "66")], NODES, LIVE, ["DJP/Jazz"]);
    expect(p).toMatchObject({ copies: [], done: ["DJP/Jazz"], refused: [] });
  });
});

describe("applyRunningCopies", () => {
  it("creates, links and fills copies; old copies move with their tracks", async () => {
    const lex = fake(NODES, { "66": ["a", "hand", "b"] });
    const links: Record<string, string> = {};
    await applyRunningCopies(planRunningCopies(CRATE, NODES, LIVE, NAMES), NODES, lex.port, (p, l) => { links[p] = l; });

    const parent = (id: string) => lex.tree.find((n) => n.id === lex.tree.find((x) => x.id === id)!.parentId)!.name;
    expect(lex.tracks.get(links.run)).toEqual(["a", "b"]);
    expect(parent(links.run)).toBe("Indie");
    expect(parent(links.jazz)).toBe("DJP");
    expect(parent("66")).toBe("Archive");
    expect(lex.tracks.get("66")).toEqual(["a", "hand", "b"]);
    expect(links.old).toBeUndefined();
  });

  it("changes nothing when anything is refused", async () => {
    const lex = fake(NODES);
    const p = planRunningCopies(CRATE, NODES, LIVE, [...NAMES, "DJP/Nope"]);
    await expect(applyRunningCopies(p, NODES, lex.port, () => {})).rejects.toThrow(/refus/);
    expect(lex.calls).toEqual([]);
  });

  it("never adds to a playlist that got tracks since the plan", async () => {
    const nodes = [...NODES, list("70", "DJP/Jazz", "31", 0)];
    const p = planRunningCopies([crate("j", "DJP/Jazz", [["c"]], "70")], nodes, LIVE, ["DJP/Jazz"]);
    const lex = fake(nodes, { "70": ["hand"] });
    await expect(applyRunningCopies(p, nodes, lex.port, () => {})).rejects.toThrow(/already has 1/);
    expect(lex.tracks.get("70")).toEqual(["hand"]);
  });

  it("stops when Lexicon silently drops tracks", async () => {
    const lex = fake(NODES);
    lex.port.addTracks = async () => {};
    await expect(applyRunningCopies(planRunningCopies(CRATE, NODES, LIVE, NAMES), NODES, lex.port, () => {})).rejects.toThrow(/0 tracks after adding 2/);
  });

  it("continues after a crash without a second copy, then has nothing left to do", async () => {
    const lex = fake(NODES, { "66": ["a", "hand", "b"] });
    const state = CRATE.map((c) => ({ ...c }));
    const store = (p: string, l: string) => { state.find((c) => c.id === p)!.lexiconPlaylistId = l; };
    const add = lex.port.addTracks;
    lex.port.addTracks = async () => { throw new Error("network"); };
    await expect(applyRunningCopies(planRunningCopies(state, NODES, LIVE, NAMES), NODES, lex.port, store)).rejects.toThrow("network");

    lex.port.addTracks = add;
    let nodes = lex.live();
    await applyRunningCopies(planRunningCopies(state, nodes, LIVE, NAMES), nodes, lex.port, store);
    expect(lex.tree.filter((n) => n.name === "DJP/Indie/DF")).toHaveLength(1);
    expect(lex.tree.filter((n) => n.name === "Indie")).toHaveLength(1);

    nodes = lex.live();
    const again = planRunningCopies(state, nodes, LIVE, NAMES);
    expect(again).toMatchObject({ copies: [], folders: [], moves: [], refused: [], done: NAMES });
  });
});
