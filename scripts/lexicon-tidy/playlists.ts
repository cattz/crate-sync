/**
 * Phase 3 executor for the Lexicon tidy-up (bean bg74): playlist cleanup.
 *
 *   1. delete every EMPTY plain playlist (re-derived live, so the list is
 *      always current — matches the audited set of 36)
 *   2. delete stale utility playlists by id, with name verification:
 *      "Duplicate Tracks 2026-03-04" (149), "Duplicate Tracks 2026-04-04" (236),
 *      test smartlist "Prueba" (217), duplicate root "Missing" smartlist (270)
 *   3. delete the Lexicon/Mobile folder (98) once all its children are gone
 *   4. move root-level strays into the Spotify folder (30):
 *      "8. 80's" (278), "XDF/26/Como electricista na auga" (269)
 *
 * DRY-RUN by default; --execute to apply. Take a Lexicon backup first.
 *
 * Usage: npx tsx scripts/lexicon-tidy/playlists.ts [--execute]
 */

const LEX = "http://localhost:48624/v1";
const EXECUTE = process.argv.includes("--execute");

/** id → expected name; deletion is skipped if the live name differs. */
const DELETE_BY_ID: Record<number, string> = {
  149: "Duplicate Tracks 2026-03-04",
  236: "Duplicate Tracks 2026-04-04",
  217: "Prueba",
  270: "Missing",
};

const MOVE_TO_SPOTIFY: Record<number, string> = {
  278: "8. 80's",
  269: "XDF/26/Como electricista na auga",
};
const SPOTIFY_FOLDER_ID = 30;
const MOBILE_FOLDER_ID = 98;

interface PlaylistNode {
  id: number;
  name: string;
  type: string;
  parentId: number | null;
  playlists?: PlaylistNode[];
}

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${LEX}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

function flatten(nodes: PlaylistNode[], path = ""): Array<PlaylistNode & { path: string }> {
  const out: Array<PlaylistNode & { path: string }> = [];
  for (const n of nodes) {
    const p = `${path}/${n.name}`;
    out.push({ ...n, path: p });
    out.push(...flatten(n.playlists ?? [], p));
  }
  return out;
}

async function trackCount(id: number): Promise<number | null> {
  try {
    const d = await api("GET", `/playlist?id=${id}`);
    const pl = d.data?.playlist ?? d.data ?? d;
    return (pl.trackIds ?? []).length;
  } catch {
    return null; // smartlists 400 here
  }
}

function act(msg: string): void {
  console.log(`${EXECUTE ? "APPLY " : "DRY   "} ${msg}`);
}

async function main() {
  const tree = await api("GET", "/playlists");
  const roots = (tree.data?.playlists ?? []) as PlaylistNode[];
  const flat = flatten(roots);
  const byId = new Map(flat.map((n) => [n.id, n]));
  const toDelete: number[] = [];

  // 1. live-derived empty plain playlists
  for (const n of flat) {
    if (n.type !== "2") continue;
    const count = await trackCount(n.id);
    if (count === 0) {
      act(`delete empty playlist ${n.path} (#${n.id})`);
      toDelete.push(n.id);
    }
  }

  // 2. stale utility playlists by id (name-verified)
  for (const [idStr, expectedName] of Object.entries(DELETE_BY_ID)) {
    const id = Number(idStr);
    const live = byId.get(id);
    if (!live) {
      console.log(`SKIP   #${id} ("${expectedName}") not found — already gone?`);
      continue;
    }
    if (live.name !== expectedName) {
      console.log(`SKIP   #${id} name mismatch: expected "${expectedName}", live "${live.name}" — not deleting`);
      continue;
    }
    act(`delete ${live.path} (#${id})`);
    toDelete.push(id);
  }

  // 3. Mobile folder once emptied
  const mobile = byId.get(MOBILE_FOLDER_ID);
  if (mobile && mobile.name === "Mobile") {
    const children = (mobile.playlists ?? []).map((c) => c.id);
    const leftover = children.filter((c) => !toDelete.includes(c));
    if (leftover.length === 0) {
      act(`delete emptied folder ${mobile.path} (#${MOBILE_FOLDER_ID})`);
      toDelete.push(MOBILE_FOLDER_ID);
    } else {
      console.log(`SKIP   Mobile folder keeps ${leftover.length} non-empty child(ren) — not deleting folder`);
    }
  }

  if (toDelete.length) {
    act(`DELETE /playlists ids=[${toDelete.join(", ")}] (${toDelete.length} playlists)`);
    if (EXECUTE) await api("DELETE", "/playlists", { ids: toDelete });
  }

  // 4. move root strays into Spotify folder
  for (const [idStr, expectedName] of Object.entries(MOVE_TO_SPOTIFY)) {
    const id = Number(idStr);
    const live = byId.get(id);
    if (!live || live.name !== expectedName) {
      console.log(`SKIP   move #${id}: not found or name mismatch (live: "${live?.name ?? "-"}")`);
      continue;
    }
    if (live.parentId === SPOTIFY_FOLDER_ID) continue;
    act(`move "${live.name}" (#${id}) → Spotify folder (#${SPOTIFY_FOLDER_ID})`);
    if (EXECUTE) {
      try {
        await api("PATCH", "/playlist", { id, parentId: SPOTIFY_FOLDER_ID });
      } catch (err) {
        console.log(`WARN   PATCH /playlist parentId failed for #${id} — move it in the Lexicon UI instead (${err})`);
      }
    }
  }

  console.log(`\n${EXECUTE ? "Applied." : "Dry run only — re-run with --execute after Lexicon backup + sign-off."}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
