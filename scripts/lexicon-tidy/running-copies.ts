/**
 * Runner for the running-list copies (bean af1w); rules in running-plan.ts.
 *
 * DRY-RUN by default. --execute first backs up Lexicon's and crate-sync's
 * databases and saves every playlist's tracks, applies the plan through the
 * Lexicon API, then checks that no existing
 * playlist lost or gained a track and that the tree matches the preview.
 *
 * Usage: npx tsx scripts/lexicon-tidy/running-copies.ts [--execute]
 *        CRATE_SYNC_DB=<path> to use another crate-sync database
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { LexiconService } from "../../src/services/lexicon-service.ts";
import { loadConfig } from "../../src/config.ts";
import { render, type NodeType, type PNode } from "./playlist-plan.ts";
import { applyRunningCopies, planRunningCopies, type CratePlaylist, type LexiconPort } from "./running-plan.ts";

const LEXICON_DB = join(homedir(), "Library/Application Support/lexicon/main.db");
const CRATE_DB = resolve(process.env.CRATE_SYNC_DB ?? "data/crate-sync.db");
const EXECUTE = process.argv.includes("--execute");

const config = loadConfig().lexicon;
const lexicon = new LexiconService(config);
const BASE = config.url.replace(/\/+$/, "") + "/v1";

/** Writes are not retried: a repeated create would leave a second playlist. */
async function write(method: "POST" | "PATCH", path: string, body: unknown): Promise<any> {
  const res = await fetch(BASE + path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

const port: LexiconPort = {
  async createNode(name, type, parentId) {
    const r = await write("POST", "/playlist", { name, type, parentId: Number(parentId) });
    const id = r?.data?.id ?? r?.id;
    if (id == null) throw new Error(`create "${name}": no id returned`);
    return String(id);
  },
  async move(id, parentId) {
    await write("PATCH", "/playlist", { id: Number(id), parentId: Number(parentId) });
  },
  async addTracks(id, trackIds) {
    await write("PATCH", "/playlist-tracks", { id: Number(id), trackIds: trackIds.map(Number) });
  },
  async getTrackIds(id) {
    const p = await lexicon.getPlaylist(id);
    if (!p) throw new Error(`#${id} not found`);
    return p.trackIds;
  },
};

/** The tree with ROOT, plus the tracks of every plain playlist. */
async function readLexicon(): Promise<{ nodes: PNode[]; tracks: Map<string, string[]> }> {
  const tree = await lexicon.getPlaylistTree();
  const ids = new Set(tree.map((n) => n.id));
  const roots = new Set(tree.filter((n) => !n.parentId || !ids.has(n.parentId)).map((n) => n.parentId));
  if (roots.size !== 1 || roots.has(null)) throw new Error("cannot tell Lexicon's ROOT folder");
  const tracks = new Map<string, string[]>();
  const plain = tree.filter((n) => n.type === "2");
  await Promise.all(
    [0, 1, 2, 3].map(async (w) => {
      for (let i = w; i < plain.length; i += 4) tracks.set(plain[i].id, await port.getTrackIds(plain[i].id));
    }),
  );
  const nodes: PNode[] = tree.map((n) => ({
    id: n.id, name: n.name, type: n.type as NodeType, parentId: n.parentId, trackCount: tracks.get(n.id)?.length ?? null,
  }));
  nodes.push({ id: [...roots][0]!, name: "ROOT", type: "1", parentId: null, trackCount: null });
  return { nodes, tracks };
}

function readCrate(db: Database.Database): CratePlaylist[] {
  const matches = new Map<string, string[]>();
  for (const m of db
    .prepare("SELECT source_id s, target_id t FROM matches WHERE source_type='spotify' AND target_type='lexicon' AND status='confirmed' ORDER BY updated_at DESC")
    .all() as Array<{ s: string; t: string }>) {
    matches.set(m.s, [...(matches.get(m.s) ?? []), m.t]);
  }
  const songs = db.prepare("SELECT track_id t FROM playlist_tracks WHERE playlist_id = ? ORDER BY position");
  const rows = db.prepare("SELECT id, name, lexicon_playlist_id l FROM playlists WHERE name LIKE 'DJP/%'").all() as Array<{ id: string; name: string; l: string | null }>;
  return rows.map((p) => {
    const songIds = (songs.all(p.id) as Array<{ t: string }>).map((r) => r.t);
    return { id: p.id, name: p.name, lexiconPlaylistId: p.l, songIds, songs: songIds.map((t) => matches.get(t) ?? []) };
  });
}

async function main() {
  const db = new Database(CRATE_DB, { readonly: !EXECUTE, fileMustExist: true, timeout: 10_000 });
  const [before, live] = await Promise.all([readLexicon(), lexicon.getTracks()]);
  const crate = readCrate(db);
  const p = planRunningCopies(crate, before.nodes, new Set(live.map((t) => t.id)));

  const linked = new Set(crate.map((c) => c.lexiconPlaylistId).filter((id): id is string => !!id));
  console.log(`crate-sync DB: ${CRATE_DB}\n\n=== NEW COPIES (${p.copies.length}) ===`);
  for (const c of p.copies) {
    console.log(`  + ${[...c.folder, c.name].join(" / ")}  ${c.trackIds.length} tracks (${c.songs} songs on Spotify)${c.existingId ? `  fills empty #${c.existingId}` : ""}`);
  }
  console.log(`\n=== NEW FOLDERS (${p.folders.length}) ===`);
  for (const o of p.folders) if (o.op === "create-folder") console.log(`  + ${o.ref.slice(4)}`);
  console.log(`\n=== MOVES (${p.moves.length}) ===`);
  for (const o of p.moves) if (o.op === "move") console.log(`  → #${o.id} (${before.tracks.get(o.id)?.length} tracks)  ${o.from}  ⇒  ${o.to}`);
  if (p.done.length) console.log(`\nAlready copied, left alone: ${p.done.join(", ")}`);
  if (p.waiting.length) console.error(`Not moved, no copy of their running list yet: ${p.waiting.join(", ")}`);
  if (p.refused.length) console.log(`\n=== REFUSED (${p.refused.length}) ===\n  ${p.refused.join("\n  ")}`);

  if (!EXECUTE) {
    const all = render(p.final, linked).split("\n");
    const start = all.findIndex((l) => l === "📁 Spotify");
    const end = all.findIndex((l, i) => i > start && !l.startsWith(" "));
    console.log(`\n=== Spotify/ AFTER ===\n${all.slice(start, end === -1 ? undefined : end).join("\n")}`);
    console.log("\nDry run. Re-run with --execute to apply.");
    return;
  }
  if (p.refused.length) throw new Error("refusing to execute while something is refused");

  const dir = join(dirname(CRATE_DB), "tmp", `running-copies-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "before.json"), JSON.stringify({ nodes: before.nodes, tracks: Object.fromEntries(before.tracks) }));
  await db.backup(join(dir, "crate-sync.db"));
  const lexDb = new Database(LEXICON_DB, { readonly: true, fileMustExist: true });
  await lexDb.backup(join(dir, "lexicon-main.db"));
  lexDb.close();
  console.log(`\nBackups: ${dir}\nExecuting…`);

  const link = db.prepare("UPDATE playlists SET lexicon_playlist_id = ?, updated_at = ? WHERE id = ? AND lexicon_playlist_id IS NULL");
  await applyRunningCopies(p, before.nodes, port, (playlistId, lexId) => {
    if (link.run(lexId, Date.now(), playlistId).changes !== 1) throw new Error(`link for ${playlistId} not stored (created #${lexId})`);
  }, (l) => console.log(`  ok ${l}`));

  const after = await readLexicon();
  const filled = new Set(p.copies.map((c) => c.existingId));
  const changed = [...before.tracks].filter(([id, t]) => !filled.has(id) && JSON.stringify(after.tracks.get(id)) !== JSON.stringify(t));
  const asPlanned = render(after.nodes) === render(p.final);
  console.log(changed.length ? `PROBLEM: tracks changed in ${changed.map(([id]) => "#" + id).join(", ")}` : `All ${before.tracks.size} existing playlists kept their tracks.`);
  console.log(asPlanned ? "The tree is exactly as previewed." : "PROBLEM: the tree differs from the preview");
  if (changed.length || !asPlanned) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
