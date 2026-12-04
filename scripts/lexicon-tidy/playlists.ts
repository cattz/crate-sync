/**
 * Runner for the Lexicon playlist reorganisation (bean bg94).
 *
 * Reads the live tree (read-only from Lexicon's main.db: ids, names, types,
 * parents, track counts, smartlist rules) and crate-sync's linked ids, builds
 * the actions from playlist-spec.ts, plans them with playlist-plan.ts and
 * prints a preview: refusals, operations, and the tree before and after.
 *
 * DRY-RUN by default. --execute applies through the Lexicon API, re-checking
 * each delete live and each smartlist's rules after every move; it stops at
 * the first surprise. Refuses to run without the 2026-12-04 snapshot.
 *
 * Usage: npx tsx scripts/lexicon-tidy/playlists.ts [--execute] [--tree]
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { duplicateNames, plan, render, type NodeType, type Op, type PNode } from "./playlist-plan.ts";
import { buildActions } from "./playlist-spec.ts";

const LEX = "http://localhost:48624/v1";
const LEXICON_DB = join(homedir(), "Library/Application Support/lexicon/main.db");
const CRATE_DB = "data/crate-sync.db";
const SNAPSHOT = "data/tmp/lexicon-audit-20261204/playlist-tree.json";
const EXECUTE = process.argv.includes("--execute");
const SHOW_TREE = process.argv.includes("--tree") || !EXECUTE;

interface LiveNode extends PNode {
  smartlist: string | null;
}

function readLive(): LiveNode[] {
  const db = new Database(LEXICON_DB, { readonly: true, fileMustExist: true });
  try {
    const rows = db
      .prepare(
        `SELECT p.id, p.name, p.type, p.parentId, p.smartlist,
                (SELECT count(*) FROM LinkTrackPlaylist l WHERE l.playlistId = p.id) AS tracks
           FROM Playlist p`,
      )
      .all() as Array<{ id: number; name: string; type: string; parentId: number | null; smartlist: string | null; tracks: number }>;
    return rows.map((r) => ({
      id: String(r.id),
      name: r.name,
      type: String(r.type) as NodeType,
      parentId: r.parentId === null ? null : String(r.parentId),
      trackCount: String(r.type) === "2" ? r.tracks : null,
      smartlist: r.smartlist,
    }));
  } finally {
    db.close();
  }
}

function readLinked(): Set<string> {
  const db = new Database(CRATE_DB, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare("SELECT lexicon_playlist_id AS id FROM playlists WHERE lexicon_playlist_id IS NOT NULL").all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  } finally {
    db.close();
  }
}

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${LEX}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

function describe(op: Op): string {
  switch (op.op) {
    case "create-folder":
      return `+ folder  ${op.ref.slice(4)}`;
    case "move":
      return `→ move    #${op.id}  ${op.from}  ⇒  ${op.to}`;
    case "rename":
      return `✎ rename  #${op.id}  "${op.from}"  ⇒  "${op.name}"`;
    case "delete": {
      const what = op.type === "1" ? "folder" : op.type === "3" ? "smartlist" : `${op.trackCount} tracks`;
      return `✗ delete  #${op.id}  ${op.path}  (${what})`;
    }
  }
}

async function execute(ops: Op[], before: LiveNode[]): Promise<void> {
  const refs = new Map<string, string>();
  const resolve = (id: string) => refs.get(id) ?? id;
  const rulesBefore = new Map(before.filter((n) => n.type === "3").map((n) => [n.id, n.smartlist]));
  const checkSmartlists = () => {
    for (const n of readLive()) {
      if (n.type !== "3" || !rulesBefore.has(n.id)) continue;
      if (n.smartlist !== rulesBefore.get(n.id)) throw new Error(`smartlist #${n.id} "${n.name}" rules changed — stopping`);
    }
  };

  for (const [i, op] of ops.entries()) {
    const label = `[${i + 1}/${ops.length}] ${describe(op)}`;
    switch (op.op) {
      case "create-folder": {
        const res = await api("POST", "/playlist", { name: op.name, type: "1", parentId: Number(resolve(op.parent)) });
        const id = String(res?.data?.id ?? "");
        if (!id) throw new Error(`${label}: no id returned`);
        refs.set(op.ref, id);
        break;
      }
      case "move":
        await api("PATCH", "/playlist", { id: Number(op.id), parentId: Number(resolve(op.parent)) });
        checkSmartlists();
        break;
      case "rename":
        await api("PATCH", "/playlist", { id: Number(op.id), name: op.name });
        break;
      case "delete": {
        // Re-check live: same name, folder still empty, same track count.
        const live = readLive();
        const n = live.find((x) => x.id === op.id);
        if (!n) throw new Error(`${label}: gone already`);
        if (n.name !== op.name) throw new Error(`${label}: live name is "${n.name}"`);
        if (n.type === "1" && live.some((x) => x.parentId === op.id)) throw new Error(`${label}: folder not empty live`);
        if (n.type === "2" && n.trackCount !== op.trackCount) throw new Error(`${label}: live has ${n.trackCount} tracks`);
        await api("DELETE", "/playlists", { ids: [Number(op.id)] });
        break;
      }
    }
    console.log(`  ok ${label}`);
  }
}

async function main() {
  if (!existsSync(SNAPSHOT)) {
    console.error(`Refusing: snapshot ${SNAPSHOT} missing (restore reference).`);
    process.exit(1);
  }
  const live = readLive();
  const linked = readLinked();
  const missingLinks = [...linked].filter((id) => !live.some((n) => n.id === id && n.type === "2"));
  if (missingLinks.length) {
    console.error(`Refusing: linked ids not plain playlists in Lexicon: ${missingLinks.join(", ")}`);
    process.exit(1);
  }

  const actions = buildActions(live, linked);
  const result = plan(live, actions, linked);

  if (SHOW_TREE) {
    console.log("=== BEFORE ===\n" + render(live, linked) + "\n");
    console.log("=== AFTER ===\n" + render(result.final, linked) + "\n");
  }
  console.log(`=== OPERATIONS (${result.ops.length}) ===`);
  for (const op of result.ops) console.log("  " + describe(op));
  const counts = (ns: PNode[]) => ns.filter((n) => n.parentId !== null).length;
  console.log(`\nNodes: ${counts(live)} → ${counts(result.final)}`);
  const dups = duplicateNames(result.final);
  console.log(`Duplicate playlist names after: ${dups.length ? dups.join(", ") : "none"}`);
  const rootPlain = result.final.filter((n) => n.parentId === "1" && n.type !== "1").map((n) => n.name);
  console.log(`Non-folders at ROOT after: ${rootPlain.length ? rootPlain.join(", ") : "none"}`);

  if (result.refused.length) {
    console.log(`\n=== REFUSED (${result.refused.length}) ===`);
    for (const r of result.refused) console.log(`  ${r.action.kind} ${"id" in r.action ? "#" + r.action.id : ""}: ${r.reason}`);
  }

  if (!EXECUTE) {
    console.log("\nDry run. Re-run with --execute to apply.");
    return;
  }
  if (result.refused.length) {
    console.error("\nRefusing to execute while actions are refused. Fix the spec first.");
    process.exit(1);
  }
  console.log("\nExecuting…");
  await execute(result.ops, live);

  const after = readLive();
  const lost = live.filter(
    (n) => n.type === "2" && after.some((a) => a.id === n.id) && after.find((a) => a.id === n.id)!.trackCount !== n.trackCount,
  );
  console.log(lost.length ? `Track counts changed: ${lost.map((n) => "#" + n.id).join(", ")}` : "Track counts unchanged on every surviving playlist.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
