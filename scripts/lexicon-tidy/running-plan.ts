/**
 * Lexicon copies for the running lists (bean af1w): planning and execution,
 * without any I/O of its own (see running-copies.ts for the runner).
 *
 * Archiving renamed the old Spotify lists, and their Lexicon copies followed
 * by id. The copies hold tracks their Spotify list doesn't, so none is reused:
 * every running list gets a new playlist, and the old copies move, untouched,
 * to Spotify/DJP/Archive.
 *
 * Safety rules:
 * - tracks are only ever added, and only to a playlist that is empty live;
 *   nothing is deleted, renamed or replaced;
 * - a running list whose name already exists in Lexicon is refused;
 * - the link is stored before the tracks go in, so a run that stops halfway
 *   continues on the same playlist instead of creating a second one;
 * - an old copy moves only when a running list with a copy holds all its songs,
 *   so nothing goes to the archive before its replacement exists.
 */
import { plan, type Action, type Op, type PNode } from "./playlist-plan.ts";

/** Running lists ready to be copied, by Spotify name. Add groups as they are merged. */
export const RUNNING_LISTS = [
  "DJP/Indie/SL", "DJP/Indie/MT", "DJP/Indie/DF",
  "DJP/Electronica/SL", "DJP/Electronica/MT", "DJP/Electronica/DF",
  "DJP/Soul-Funk", "DJP/Jazz", "DJP/Hip-Hop", "DJP/Rock", "DJP/Disco", "DJP/Blues", "DJP/Electropop",
  "DJP/Theme/Sunset", "DJP/Theme/Petardo",
];

export const ARCHIVE_FOLDER = ["Spotify", "DJP", "Archive"];

/** Spotify/<folders of the name>: DJP/Indie/SL → Spotify/DJP/Indie, DJP/Jazz → Spotify/DJP. */
export function runningFolder(name: string): string[] {
  return ["Spotify", ...name.split("/").slice(0, -1)];
}

export interface CratePlaylist {
  id: string;
  name: string;
  lexiconPlaylistId: string | null;
  /** Per song, in order: its confirmed Lexicon track ids, newest match first. */
  songs: string[][];
  /** crate-sync track ids of the same songs. */
  songIds: string[];
}

export interface Copy {
  playlistId: string;
  name: string;
  folder: string[];
  /** Set when an earlier run created the playlist but did not fill it. */
  existingId: string | null;
  trackIds: string[];
  songs: number;
}

export interface RunningPlan {
  copies: Copy[];
  /** Running lists already copied: left alone. */
  done: string[];
  /** Archived lists whose copy stays put: their running list has no copy yet. */
  waiting: string[];
  folders: Op[];
  moves: Op[];
  refused: string[];
  final: PNode[];
}

export function planRunningCopies(
  crate: CratePlaylist[],
  nodes: PNode[],
  liveTrackIds: ReadonlySet<string>,
  names: string[] = RUNNING_LISTS,
): RunningPlan {
  const refused: string[] = [];
  const done: string[] = [];
  const copies: Copy[] = [];
  const byId = new Map(nodes.map((n) => [n.id, n]));

  for (const name of names) {
    const found = crate.filter((p) => p.name === name);
    if (found.length !== 1) {
      refused.push(`${name}: ${found.length} crate-sync playlists with this name`);
      continue;
    }
    const p = found[0];
    let existingId: string | null = null;
    if (p.lexiconPlaylistId) {
      const n = byId.get(p.lexiconPlaylistId);
      if (!n || n.type !== "2") {
        refused.push(`${name}: linked to #${p.lexiconPlaylistId}, which is not a playlist in Lexicon`);
        continue;
      }
      if (n.trackCount === null) {
        refused.push(`${name}: track count of #${n.id} unknown`);
        continue;
      }
      if (n.trackCount > 0) {
        done.push(name);
        continue;
      }
      existingId = n.id;
    } else if (nodes.some((n) => n.name === name)) {
      refused.push(`${name}: Lexicon already has something with this name`);
      continue;
    }

    // Two versions of a song on Spotify can match one Lexicon track: add it once.
    const trackIds = [...new Set(p.songs.map((ids) => ids.find((id) => liveTrackIds.has(id))).filter((id) => id !== undefined))];
    if (trackIds.length === 0) {
      refused.push(`${name}: no song has a confirmed match in Lexicon`);
      continue;
    }
    copies.push({ playlistId: p.id, name, folder: runningFolder(name), existingId, trackIds, songs: p.songs.length });
  }

  const actions: Action[] = copies.filter((c) => !c.existingId).map((c) => ({ kind: "folder", path: c.folder }));
  const copied = new Set([...done, ...copies.map((c) => c.name)]);
  const covers = crate.filter((p) => copied.has(p.name)).map((p) => new Set(p.songIds));
  const linkedArchive = crate.filter((p) => p.name.startsWith("DJP/Archive/") && p.lexiconPlaylistId);
  const archived = linkedArchive.filter((p) => p.songIds.length > 0 && covers.some((c) => p.songIds.every((s) => c.has(s))));
  const waiting = linkedArchive.filter((p) => !archived.includes(p)).map((p) => p.name);
  if (archived.length) actions.push({ kind: "folder", path: ARCHIVE_FOLDER });
  for (const p of archived) {
    const n = byId.get(p.lexiconPlaylistId!);
    if (!n || n.type !== "2") refused.push(`${p.name}: linked to #${p.lexiconPlaylistId}, which is not a playlist in Lexicon`);
    else actions.push({ kind: "move", id: n.id, expect: n.name, to: ARCHIVE_FOLDER });
  }

  const tree = plan(nodes, actions, new Set());
  for (const r of tree.refused) refused.push(`${r.action.kind}: ${r.reason}`);

  const final = tree.final.map((n) => ({ ...n }));
  for (const c of copies) {
    if (c.existingId) {
      final.find((n) => n.id === c.existingId)!.trackCount = c.trackIds.length;
      continue;
    }
    const parentId = folderId(final, c.folder);
    final.push({ id: `copy:${c.name}`, name: c.name, type: "2", parentId, trackCount: c.trackIds.length });
  }

  return {
    copies,
    done,
    waiting,
    folders: tree.ops.filter((o) => o.op === "create-folder"),
    moves: tree.ops.filter((o) => o.op === "move"),
    refused,
    final,
  };
}

/** Id of a folder path; throws when a level is missing or ambiguous. */
function folderId(nodes: PNode[], path: string[]): string {
  let cur = nodes.find((n) => n.parentId === null)!;
  for (const name of path) {
    const m = nodes.filter((n) => n.type === "1" && n.parentId === cur.id && n.name === name);
    if (m.length !== 1) throw new Error(`folder ${path.join(" / ")}: ${m.length} matches for "${name}"`);
    cur = m[0];
  }
  return cur.id;
}

export interface LexiconPort {
  createNode(name: string, type: "1" | "2", parentId: string): Promise<string>;
  move(id: string, parentId: string): Promise<void>;
  addTracks(id: string, trackIds: string[]): Promise<void>;
  getTrackIds(id: string): Promise<string[]>;
}

/** Applies a plan. Stops at the first surprise. */
export async function applyRunningCopies(
  p: RunningPlan,
  nodes: PNode[],
  lexicon: LexiconPort,
  storeLink: (playlistId: string, lexiconPlaylistId: string) => void,
  log: (line: string) => void = () => {},
): Promise<void> {
  if (p.refused.length) throw new Error("refusing to apply a plan with refusals");
  const refs = new Map<string, string>();
  const real = (id: string) => refs.get(id) ?? id;
  const simulated = [...nodes];

  for (const op of p.folders) {
    if (op.op !== "create-folder") continue;
    refs.set(op.ref, await lexicon.createNode(op.name, "1", real(op.parent)));
    simulated.push({ id: op.ref, name: op.name, type: "1", parentId: op.parent, trackCount: null });
    log(`folder ${op.ref.slice(4)}`);
  }

  for (const c of p.copies) {
    let id = c.existingId;
    if (!id) {
      id = await lexicon.createNode(c.name, "2", real(folderId(simulated, c.folder)));
      storeLink(c.playlistId, id);
    }
    const before = await lexicon.getTrackIds(id);
    if (before.length) throw new Error(`${c.name}: #${id} already has ${before.length} tracks`);
    await lexicon.addTracks(id, c.trackIds);
    const after = await lexicon.getTrackIds(id);
    if (after.length !== c.trackIds.length || after.some((t, i) => t !== c.trackIds[i])) {
      throw new Error(`${c.name}: #${id} has ${after.length} tracks after adding ${c.trackIds.length}, or in another order`);
    }
    log(`copy ${c.name} → #${id} (${after.length} tracks)`);
  }

  for (const op of p.moves) {
    if (op.op !== "move") continue;
    await lexicon.move(op.id, real(op.parent));
    log(`move #${op.id} ${op.from} ⇒ ${op.to}`);
  }
}
