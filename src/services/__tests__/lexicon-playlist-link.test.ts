import { describe, it, expect, vi } from "vitest";
import {
  resolveLexiconPlaylist,
  resolveAndLink,
  lookupByName,
  planBackfill,
  AmbiguousLexiconPlaylistError,
  LexiconPlaylistTakenError,
} from "../lexicon-playlist-link.js";
import type { LexiconPlaylist, LexiconPlaylistNode } from "../../types/lexicon.js";

// Tree modelled on the live library (2026-12-04): four "Electronica"s, one of
// them a smartlist, one a Spotify mirror, two hand-built sets.
function node(id: string, name: string, type: string, path: string[]): LexiconPlaylistNode {
  return { id, name, type, parentId: null, path };
}
const SPOTIFY = node("30", "Spotify", "1", []);
const TREE: LexiconPlaylistNode[] = [
  SPOTIFY,
  node("263", "Electronica", "1", ["Spotify"]), // folder named Electronica
  node("171", "DJP/Liked/2601-Back", "2", ["Spotify"]),
  node("207", "Electronica", "2", ["DJ-Permanente", "Marisco"]),
  node("135", "Electronica", "2", ["Sets", "Joyce50"]),
  node("92", "Electronica", "3", ["DJP-Smart", "Electronica"]), // smartlist
  node("72", "DJP/25/Genre/SL/Indie", "2", ["DJP-Smart", "LS", "Indie"]),
  node("300", "Dup", "2", ["Spotify"]),
  node("301", "Dup", "2", ["Spotify", "Other"]),
  node("400", "Both", "2", ["Spotify", "DJP"]),
  node("401", "Both", "2", ["Sets"]),
];

function fakeLexicon(opts: {
  tree?: LexiconPlaylistNode[];
  playlists?: Record<string, LexiconPlaylist>;
  movedToParent?: boolean;
} = {}) {
  return {
    getPlaylist: vi.fn(async (id: string) => opts.playlists?.[id] ?? null),
    getPlaylistTree: vi.fn(async () => opts.tree ?? TREE),
    createPlaylist: vi.fn(async (name: string, parentId?: string) => ({
      id: "999",
      name,
      trackIds: [],
      type: "2",
      parentId: parentId ?? null,
      movedToParent: parentId ? (opts.movedToParent ?? true) : undefined,
    })),
  };
}

describe("lookupByName", () => {
  it("ignores folders and smartlists with the same name", () => {
    const tree = [SPOTIFY, node("1", "X", "1", ["Spotify"]), node("2", "X", "3", []), node("3", "X", "2", ["Sets"])];
    expect(lookupByName(tree, "X")).toEqual({ kind: "one", node: tree[3] });
  });

  it("prefers the single match inside the Spotify folder over matches elsewhere", () => {
    const r = lookupByName(TREE, "Both");
    expect(r.kind).toBe("one");
    expect(r.kind === "one" && r.node.id).toBe("400");
  });

  it("is ambiguous with two matches inside the Spotify folder", () => {
    expect(lookupByName(TREE, "Dup").kind).toBe("ambiguous");
  });

  it("is ambiguous with two plain matches outside the Spotify folder", () => {
    const r = lookupByName(TREE, "Electronica");
    expect(r.kind).toBe("ambiguous");
    expect(r.kind === "ambiguous" && r.candidates.map((c) => c.id).sort()).toEqual(["135", "207"]);
  });

  it("only treats a top-level Spotify folder as the mirror home", () => {
    const tree = [node("1", "X", "2", ["Sets", "Spotify"]), node("2", "X", "2", ["Other"])];
    expect(lookupByName(tree, "X").kind).toBe("ambiguous");
  });

  it("finds nothing in an empty tree", () => {
    expect(lookupByName([], "X")).toEqual({ kind: "none" });
  });
});

describe("resolveLexiconPlaylist", () => {
  it("follows a stored id even when the Lexicon playlist was renamed and moved", async () => {
    const lex = fakeLexicon({ playlists: { "72": { id: "72", name: "renamed in Lexicon", trackIds: [], type: "2" } } });
    const r = await resolveLexiconPlaylist(lex, { name: "DJP/25/Genre/SL/Indie", lexiconPlaylistId: "72" });
    expect(r).toEqual({ lexiconPlaylistId: "72", how: "stored", staleIdCleared: false });
    expect(lex.getPlaylistTree).not.toHaveBeenCalled();
    expect(lex.createPlaylist).not.toHaveBeenCalled();
  });

  it("a stored id wins even when the name is ambiguous", async () => {
    const lex = fakeLexicon({ playlists: { "135": { id: "135", name: "Electronica", trackIds: [], type: "2" } } });
    const r = await resolveLexiconPlaylist(lex, { name: "Electronica", lexiconPlaylistId: "135" });
    expect(r.lexiconPlaylistId).toBe("135");
  });

  it("falls back to the name when the stored id no longer exists", async () => {
    const lex = fakeLexicon();
    const r = await resolveLexiconPlaylist(lex, { name: "DJP/Liked/2601-Back", lexiconPlaylistId: "5" });
    expect(r).toEqual({ lexiconPlaylistId: "171", how: "name", staleIdCleared: true });
  });

  it("does not follow a stored id that now points at a folder or smartlist", async () => {
    const lex = fakeLexicon({ playlists: { "92": { id: "92", name: "Electronica", trackIds: [], type: "3" } } });
    await expect(
      resolveLexiconPlaylist(lex, { name: "Electronica", lexiconPlaylistId: "92" }),
    ).rejects.toBeInstanceOf(AmbiguousLexiconPlaylistError);
  });

  it("refuses an ambiguous name and never creates anything", async () => {
    const lex = fakeLexicon();
    const err = await resolveLexiconPlaylist(lex, { name: "Electronica", lexiconPlaylistId: null }).catch((e) => e);
    expect(err).toBeInstanceOf(AmbiguousLexiconPlaylistError);
    expect(err.candidates.map((c: { path: string }) => c.path).sort()).toEqual([
      "DJ-Permanente / Marisco / Electronica",
      "Sets / Joyce50 / Electronica",
    ]);
    expect(lex.createPlaylist).not.toHaveBeenCalled();
  });

  it("refuses a name match already linked to another crate-sync playlist", async () => {
    const lex = fakeLexicon();
    await expect(
      resolveLexiconPlaylist(lex, { name: "DJP/Liked/2601-Back", lexiconPlaylistId: null }, new Set(["171"])),
    ).rejects.toBeInstanceOf(LexiconPlaylistTakenError);
  });

  it("creates a missing playlist inside the Spotify folder", async () => {
    const lex = fakeLexicon();
    const r = await resolveLexiconPlaylist(lex, { name: "Brand new", lexiconPlaylistId: null });
    expect(lex.createPlaylist).toHaveBeenCalledWith("Brand new", "30");
    expect(r).toEqual({ lexiconPlaylistId: "999", how: "created", staleIdCleared: false, inSpotifyFolder: true });
  });

  it("reports when Lexicon refused to move the new playlist into the folder", async () => {
    const lex = fakeLexicon({ movedToParent: false });
    const r = await resolveLexiconPlaylist(lex, { name: "Brand new", lexiconPlaylistId: null });
    expect(r.inSpotifyFolder).toBe(false);
  });

  it("creates at the root when there is no Spotify folder (empty tree)", async () => {
    const lex = fakeLexicon({ tree: [] });
    const r = await resolveLexiconPlaylist(lex, { name: "First", lexiconPlaylistId: null });
    expect(lex.createPlaylist).toHaveBeenCalledWith("First", undefined);
    expect(r.how).toBe("created");
    expect(r.inSpotifyFolder).toBe(false);
  });
});

describe("resolveAndLink", () => {
  function links(linked: string[] = []) {
    return {
      setLexiconPlaylistId: vi.fn(),
      lexiconIdsLinkedElsewhere: vi.fn(() => new Set(linked)),
    };
  }

  it("stores the id found by name", async () => {
    const l = links();
    await resolveAndLink(fakeLexicon(), l, { id: "p1", name: "DJP/Liked/2601-Back", lexiconPlaylistId: null });
    expect(l.setLexiconPlaylistId).toHaveBeenCalledWith("p1", "171");
  });

  it("does not rewrite an unchanged stored id", async () => {
    const l = links();
    const lex = fakeLexicon({ playlists: { "171": { id: "171", name: "x", trackIds: [], type: "2" } } });
    await resolveAndLink(lex, l, { id: "p1", name: "DJP/Liked/2601-Back", lexiconPlaylistId: "171" });
    expect(l.setLexiconPlaylistId).not.toHaveBeenCalled();
  });

  it("leaves the stored link untouched when resolution refuses", async () => {
    const l = links();
    await expect(
      resolveAndLink(fakeLexicon(), l, { id: "p1", name: "Electronica", lexiconPlaylistId: "5" }),
    ).rejects.toBeInstanceOf(AmbiguousLexiconPlaylistError);
    expect(l.setLexiconPlaylistId).not.toHaveBeenCalled();
  });
});

describe("planBackfill", () => {
  it("links unambiguous names, lists ambiguous ones, counts the rest", () => {
    const plan = planBackfill(
      [
        { id: "a", name: "DJP/Liked/2601-Back", lexiconPlaylistId: null },
        { id: "b", name: "Electronica", lexiconPlaylistId: null },
        { id: "c", name: "Not in Lexicon", lexiconPlaylistId: null },
        { id: "d", name: "DJP/25/Genre/SL/Indie", lexiconPlaylistId: "72" }, // already linked
      ],
      TREE,
    );
    expect(plan.link).toEqual([
      { playlistId: "a", name: "DJP/Liked/2601-Back", lexiconPlaylistId: "171", path: "Spotify / DJP/Liked/2601-Back" },
    ]);
    expect(plan.ambiguous.map((x) => x.playlistId)).toEqual(["b"]);
    expect(plan.unmatched).toBe(1);
  });

  it("does not link two same-named crate-sync playlists to one Lexicon playlist", () => {
    const plan = planBackfill(
      [
        { id: "a", name: "DJP/Liked/2601-Back", lexiconPlaylistId: null },
        { id: "b", name: "DJP/Liked/2601-Back", lexiconPlaylistId: null },
      ],
      TREE,
    );
    expect(plan.link).toEqual([]);
    expect(plan.ambiguous.map((x) => x.playlistId).sort()).toEqual(["a", "b"]);
  });

  it("does not link a Lexicon playlist that another playlist already holds", () => {
    const plan = planBackfill(
      [
        { id: "a", name: "renamed on Spotify", lexiconPlaylistId: "171" },
        { id: "b", name: "DJP/Liked/2601-Back", lexiconPlaylistId: null },
      ],
      TREE,
    );
    expect(plan.link).toEqual([]);
    expect(plan.ambiguous.map((x) => x.playlistId)).toEqual(["b"]);
  });

  it("handles empty inputs", () => {
    expect(planBackfill([], [])).toEqual({ link: [], ambiguous: [], unmatched: 0 });
  });
});
