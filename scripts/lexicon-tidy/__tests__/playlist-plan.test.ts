import { describe, expect, it } from "vitest";
import { duplicateNames, plan, render, type Action, type PNode } from "../playlist-plan.ts";
import { buildActions, copyFolder, sessionName } from "../playlist-spec.ts";

const folder = (id: string, name: string, parentId: string): PNode => ({ id, name, type: "1", parentId, trackCount: null });
const list = (id: string, name: string, parentId: string, trackCount: number): PNode => ({ id, name, type: "2", parentId, trackCount });
const smart = (id: string, name: string, parentId: string): PNode => ({ id, name, type: "3", parentId, trackCount: null });
const ROOT: PNode = { id: "1", name: "ROOT", type: "1", parentId: null, trackCount: null };
const none = new Set<string>();

describe("plan: deletes", () => {
  it("deletes an empty plain playlist", () => {
    const r = plan([ROOT, list("5", "Empty", "1", 0)], [{ kind: "delete", id: "5", expect: "Empty" }], none);
    expect(r.refused).toEqual([]);
    expect(r.ops).toEqual([expect.objectContaining({ op: "delete", id: "5", trackCount: 0 })]);
    expect(r.final.map((n) => n.id)).toEqual(["1"]);
  });

  it("refuses a playlist with tracks", () => {
    const r = plan([ROOT, list("5", "Set", "1", 12)], [{ kind: "delete", id: "5", expect: "Set" }], none);
    expect(r.ops).toEqual([]);
    expect(r.refused[0].reason).toMatch(/12 tracks/);
  });

  it("deletes tracks only with the exact allowed count", () => {
    const nodes = [ROOT, list("5", "Report", "1", 45)];
    expect(plan(nodes, [{ kind: "delete", id: "5", expect: "Report", allowTracks: 45 }], none).ops).toHaveLength(1);
    const off = plan(nodes, [{ kind: "delete", id: "5", expect: "Report", allowTracks: 44 }], none);
    expect(off.ops).toEqual([]);
    expect(off.refused).toHaveLength(1);
  });

  it("never deletes a linked copy, even when empty", () => {
    const r = plan([ROOT, list("5", "DJP/25/Venue/Quinto/250725", "1", 0)], [{ kind: "delete", id: "5", expect: "DJP/25/Venue/Quinto/250725" }], new Set(["5"]));
    expect(r.ops).toEqual([]);
    expect(r.refused[0].reason).toMatch(/linked/);
  });

  it("deletes a smartlist only when flagged", () => {
    const nodes = [ROOT, smart("7", "Prueba", "1")];
    expect(plan(nodes, [{ kind: "delete", id: "7", expect: "Prueba" }], none).refused).toHaveLength(1);
    expect(plan(nodes, [{ kind: "delete", id: "7", expect: "Prueba", smartlist: true }], none).ops).toHaveLength(1);
  });

  it("refuses a non-empty folder (Lexicon deletes folder contents)", () => {
    const r = plan([ROOT, folder("3", "F", "1"), list("4", "Kept", "3", 9)], [{ kind: "delete", id: "3", expect: "F" }], none);
    expect(r.ops).toEqual([]);
    expect(r.final).toHaveLength(3);
  });

  it("deletes a folder once its contents were deleted earlier in the plan", () => {
    const r = plan(
      [ROOT, folder("3", "F", "1"), list("4", "Empty", "3", 0)],
      [
        { kind: "delete", id: "4", expect: "Empty" },
        { kind: "delete", id: "3", expect: "F" },
      ],
      none,
    );
    expect(r.ops.map((o) => o.op === "delete" && o.id)).toEqual(["4", "3"]);
  });

  it("refuses when the live name differs from the expected one", () => {
    const r = plan([ROOT, list("5", "Renamed by hand", "1", 0)], [{ kind: "delete", id: "5", expect: "Empty" }], none);
    expect(r.ops).toEqual([]);
    expect(r.refused[0].reason).toMatch(/expected "Empty"/);
  });

  it("reports ids missing from the tree", () => {
    const r = plan([ROOT], [{ kind: "delete", id: "99", expect: "Gone" }], none);
    expect(r.refused[0].reason).toMatch(/not in the live tree/);
  });
});

describe("plan: moves, renames, folders", () => {
  it("moves a linked copy (moving is allowed)", () => {
    const r = plan([ROOT, folder("30", "Spotify", "1"), list("5", "DJP/26/Chill", "1", 8)], [{ kind: "move", id: "5", expect: "DJP/26/Chill", to: ["Spotify"] }], new Set(["5"]));
    expect(r.ops).toEqual([expect.objectContaining({ op: "move", id: "5", parent: "30" })]);
  });

  it("refuses to rename a linked copy", () => {
    const r = plan([ROOT, list("5", "Electronica", "1", 8)], [{ kind: "rename", id: "5", expect: "Electronica", name: "X" }], new Set(["5"]));
    expect(r.ops).toEqual([]);
    expect(r.refused).toHaveLength(1);
  });

  it("creates missing folders once and reuses existing ones", () => {
    const r = plan(
      [ROOT, folder("30", "Spotify", "1")],
      [
        { kind: "folder", path: ["Spotify", "DJP", "Genre"] },
        { kind: "folder", path: ["Spotify", "DJP", "Venue"] },
      ],
      none,
    );
    expect(r.ops).toEqual([
      { op: "create-folder", ref: "new:Spotify/DJP", name: "DJP", parent: "30" },
      { op: "create-folder", ref: "new:Spotify/DJP/Genre", name: "Genre", parent: "new:Spotify/DJP" },
      { op: "create-folder", ref: "new:Spotify/DJP/Venue", name: "Venue", parent: "new:Spotify/DJP" },
    ]);
  });

  it("refuses a move into a missing folder", () => {
    const r = plan([ROOT, list("5", "A", "1", 1)], [{ kind: "move", id: "5", expect: "A", to: ["Nope"] }], none);
    expect(r.refused[0].reason).toMatch(/does not exist/);
  });

  it("refuses moving a folder into itself", () => {
    const r = plan([ROOT, folder("3", "A", "1"), folder("4", "B", "3")], [{ kind: "move", id: "3", expect: "A", to: ["A", "B"] }], none);
    expect(r.refused[0].reason).toMatch(/into itself/);
  });

  it("refuses an ambiguous target folder", () => {
    const r = plan([ROOT, folder("3", "Sets", "1"), folder("4", "Sets", "1"), list("5", "A", "1", 1)], [{ kind: "move", id: "5", expect: "A", to: ["Sets"] }], none);
    expect(r.refused[0].reason).toMatch(/ambiguous/);
  });

  it("skips a move that is already in place", () => {
    const r = plan([ROOT, folder("3", "Sets", "1"), list("5", "A", "3", 1)], [{ kind: "move", id: "5", expect: "A", to: ["Sets"] }], none);
    expect(r.ops).toEqual([]);
    expect(r.refused).toEqual([]);
  });
});

describe("plan: prune-empty-folders", () => {
  it("removes nested empty folders deepest first and keeps listed ones", () => {
    const r = plan(
      [ROOT, folder("2", "Lexicon", "1"), folder("3", "Mobile", "2"), folder("4", "Sets", "1"), list("5", "x", "1", 1)],
      [{ kind: "prune-empty-folders", keep: [["Sets"]] }],
      none,
    );
    expect(r.ops.map((o) => o.op === "delete" && o.id)).toEqual(["3", "2"]);
    expect(r.final.map((n) => n.id).sort()).toEqual(["1", "4", "5"]);
  });

  it("keeps folders created by the plan", () => {
    const r = plan([ROOT], [{ kind: "folder", path: ["Spotify", "_Orphaned"] }, { kind: "prune-empty-folders", keep: [] }], none);
    expect(r.ops.every((o) => o.op === "create-folder")).toBe(true);
  });

  it("never prunes a folder holding a smartlist", () => {
    const r = plan([ROOT, folder("2", "Smart", "1"), smart("3", "S", "2")], [{ kind: "prune-empty-folders", keep: [] }], none);
    expect(r.ops).toEqual([]);
  });
});

describe("spec helpers", () => {
  it("groups copies by name", () => {
    expect(copyFolder("DJP/25/Genre/SL/Indie")).toEqual(["Spotify", "DJP", "Genre"]);
    expect(copyFolder("DJP/25/Venue/Quinto/250725")).toEqual(["Spotify", "DJP", "Venue"]);
    expect(copyFolder("DJP/26/Quinto/Ext")).toEqual(["Spotify", "DJP", "Venue"]);
    expect(copyFolder("DJP/Liked/2511")).toEqual(["Spotify", "DJP", "Liked"]);
    expect(copyFolder("DJP/26/Chill")).toEqual(["Spotify", "DJP", "26"]);
    expect(copyFolder("PXD/26/Roadtrip")).toEqual(["Spotify", "EVX-PXD-XDF"]);
    expect(copyFolder("8. 80's")).toEqual(["Spotify", "Other"]);
  });

  it("renames session history names", () => {
    expect(sessionName("25/07/2025 18:02 (Quinto Pino)")).toBe("250725-Quinto Pino");
    expect(sessionName("250725-Quinto Pino")).toBeNull();
  });
});

describe("buildActions + plan on a small tree", () => {
  const nodes: PNode[] = [
    ROOT,
    { ...folder("2", "DJP-Smart", "1") },
    folder("30", "Spotify", "1"),
    folder("40", "Sets", "1"),
    folder("41", "Sessions", "1"),
    list("50", "DJP/25/Genre/SL/Indie", "2", 30), // linked, under DJP-Smart → Spotify/DJP/Genre
    list("51", "Joyce mirror", "40", 20), // linked, in Sets → stays
    list("52", "DJP/__/Liked/2510", "30", 40), // unlinked copy-looking → _Orphaned
    list("53", "Empty", "40", 0), // unlinked empty → deleted
    list("54", "DJP/25/Venue/Quinto/250725", "30", 0), // linked empty → kept
    list("55", "01/08/2025 18:37 (Madrid)", "41", 0), // empty session → deleted, not renamed
    list("56", "25/07/2025 18:02 (Quinto Pino)", "41", 18),
  ];
  const linked = new Set(["50", "51", "54"]);
  const r = plan(nodes, buildActions(nodes, linked), linked);
  const ids = (n: PNode[]) => new Map(n.map((x) => [x.id, x]));
  const final = ids(r.final);
  const tree = render(r.final, linked);

  it("never loses a playlist with tracks or a linked one", () => {
    for (const n of nodes) {
      if (n.type === "2" && (n.trackCount !== 0 || linked.has(n.id))) expect(final.has(n.id), n.name).toBe(true);
    }
  });

  it("places copies and orphans", () => {
    expect(tree).toContain("📁 Genre\n      ▸ DJP/25/Genre/SL/Indie (30) 🔗");
    expect(final.get("51")!.parentId).toBe("40");
    expect(tree).toContain("📁 _Orphaned\n    ▸ DJP/__/Liked/2510 (40)");
  });

  it("deletes only unlinked empties and renames sessions", () => {
    const deleted = r.ops.filter((o) => o.op === "delete").map((o) => (o as { id: string }).id);
    expect(deleted.sort()).toEqual(["53", "55"]);
    expect(final.get("56")!.name).toBe("250725-Quinto Pino");
    expect(final.get("2")!.name).toBe("Smart");
  });

  it("only refuses the one-off ids absent from this small tree", () => {
    expect(r.refused.every((x) => /not in the live tree/.test(x.reason))).toBe(true);
    expect(duplicateNames(r.final)).toEqual([]);
  });

  it("never asks to delete a linked id", () => {
    const actions: Action[] = buildActions(nodes, linked);
    const targets = actions.filter((a) => a.kind === "delete").map((a) => (a as { id: string }).id);
    expect(targets.some((id) => linked.has(id))).toBe(false);
  });
});
