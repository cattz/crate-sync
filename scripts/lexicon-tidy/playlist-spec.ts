/**
 * Target layout for the Lexicon playlist reorganisation (bean bg94).
 *
 *   Spotify/   crate-sync copies (linked by id), sorted by name
 *   Smart/     smartlists (was DJP-Smart + Lexicon/Smartlists)
 *   Sets/      prepared sets (incl. the old DJ-Permanente lists)
 *   Sessions/  played history
 *   Utils/     Missing, Local All, Local Lexicon
 *
 * Rules apply to whatever is live; one-off moves/renames/deletes name their
 * playlist by id AND expected name (taken from the 2026-12-04 snapshot), so a
 * changed tree makes the planner refuse rather than act on the wrong list.
 */
import { Tree, type Action, type PNode } from "./playlist-plan.ts";

export const TOP_LEVEL = ["Spotify", "Smart", "Sets", "Sessions", "Utils"];

/** Where a linked copy belongs, from its (Spotify) name. */
export function copyFolder(name: string): string[] {
  if (/^(EVX|PXD|XDF)\//.test(name)) return ["Spotify", "EVX-PXD-XDF"];
  if (!name.startsWith("DJP/")) return ["Spotify", "Other"];
  if (/\/Liked\//.test(name)) return ["Spotify", "DJP", "Liked"];
  if (/\/(Venue|Quinto)\//.test(name)) return ["Spotify", "DJP", "Venue"];
  if (/\/Genre\//.test(name)) return ["Spotify", "DJP", "Genre"];
  return ["Spotify", "DJP", name.split("/")[1] || "Other"];
}

/** "25/07/2025 18:02 (Quinto Pino)" → "250725-Quinto Pino"; null if not that shape. */
export function sessionName(name: string): string | null {
  const m = name.match(/^(\d{2})\/(\d{2})\/\d{2}(\d{2}) \d{2}:\d{2} \((.+)\)$/);
  return m ? `${m[3]}${m[2]}${m[1]}-${m[4]}` : null;
}

export function buildActions(nodes: PNode[], linkedIds: ReadonlySet<string>): Action[] {
  const tree = new Tree(nodes);
  const pathOf = (n: PNode) => tree.pathOf(n.id);
  const under = (n: PNode, prefix: string[]) => prefix.every((p, i) => pathOf(n)[i] === p);
  const plain = nodes.filter((n) => n.type === "2");

  const actions: Action[] = [];

  // 1. Smart/ is the old DJP-Smart folder, renamed (its smartlists stay put).
  actions.push({ kind: "rename", id: "2", expect: "DJP-Smart", name: "Smart" });

  // 2. Linked copies outside Sets/ go to Spotify/<group>; copies kept in a set stay.
  const moves: Action[] = [];
  const folders = new Set<string>();
  for (const n of plain) {
    if (!linkedIds.has(n.id) || under(n, ["Sets"])) continue;
    const to = copyFolder(n.name);
    if (pathOf(n).join("/") === to.join("/")) continue;
    folders.add(to.join("/"));
    moves.push({ kind: "move", id: n.id, expect: n.name, to });
  }

  // 3. Unlinked lists that look like copies (in Spotify/, DJP-Smart/LS or at
  //    ROOT) but have no Spotify playlist behind them: kept, set aside.
  for (const n of plain) {
    if (linkedIds.has(n.id) || n.trackCount === 0) continue;
    const p = pathOf(n);
    const looksLikeCopy =
      (p[0] === "Spotify" && p[1] !== "_Orphaned") || (p[0] === "DJP-Smart" && p[1] === "LS") || p.length === 0;
    if (!looksLikeCopy) continue;
    folders.add("Spotify/_Orphaned");
    moves.push({ kind: "move", id: n.id, expect: n.name, to: ["Spotify", "_Orphaned"] });
  }

  for (const f of [...folders].sort()) actions.push({ kind: "folder", path: f.split("/") });
  actions.push({ kind: "folder", path: ["Sets"] });
  actions.push(...moves);

  // 4. One-off moves (folders move with their contents).
  actions.push(
    { kind: "move", id: "95", expect: "Indie - New stuff", to: ["Smart", "Indie"] },
    { kind: "move", id: "225", expect: "Spotify Playlists", to: ["Smart"] },
    { kind: "rename", id: "225", expect: "Spotify Playlists", name: "Spotify tags" },
    { kind: "move", id: "232", expect: "Utils", to: [] },
    { kind: "move", id: "189", expect: "24 BackToTheVado", to: ["Sets"] },
    { kind: "move", id: "201", expect: "Bboy", to: ["Sets"] },
    { kind: "move", id: "206", expect: "Marisco", to: ["Sets"] },
    { kind: "move", id: "205", expect: "25 Bangers", to: ["Sets"] },
  );

  // 5. Free duplicate names (hand-built lists and smartlists only).
  actions.push(
    { kind: "rename", id: "207", expect: "Electronica", name: "Marisco Electronica" },
    { kind: "rename", id: "135", expect: "Electronica", name: "Joyce50 Electronica" },
    { kind: "rename", id: "133", expect: "Indie", name: "Joyce50 Indie" },
    { kind: "rename", id: "92", expect: "Electronica", name: "All Electronica" },
    { kind: "rename", id: "77", expect: "Indie", name: "All Indie" },
  );

  // 6. Sessions named "DD/MM/YYYY HH:MM (Venue)" → "YYMMDD-Venue" like the rest.
  for (const n of plain) {
    const renamed = under(n, ["Sessions"]) && n.trackCount !== 0 ? sessionName(n.name) : null;
    if (renamed) actions.push({ kind: "rename", id: n.id, expect: n.name, name: renamed });
  }

  // 7. Deletes: every unlinked empty playlist, stale reports, test smartlists.
  for (const n of plain) {
    if (n.trackCount === 0 && !linkedIds.has(n.id)) actions.push({ kind: "delete", id: n.id, expect: n.name });
  }
  const report = (id: string, name: string) => {
    const n = tree.nodes.get(id);
    if (n?.trackCount != null) actions.push({ kind: "delete", id, expect: name, allowTracks: n.trackCount });
  };
  report("149", "Duplicate Tracks 2026-03-04");
  report("236", "Duplicate Tracks 2026-04-04");
  actions.push(
    { kind: "delete", id: "217", expect: "Prueba", smartlist: true },
    { kind: "delete", id: "270", expect: "Missing", smartlist: true }, // ROOT copy; Utils/Missing stays
  );

  // 8. Then every folder left empty, except the top level.
  actions.push({ kind: "prune-empty-folders", keep: TOP_LEVEL.map((t) => [t]) });

  return actions;
}
