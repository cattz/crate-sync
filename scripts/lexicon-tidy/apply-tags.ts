/**
 * Phase 2 executor for the Lexicon tag tidy-up (bean bg74).
 *
 * Applies the decision table in tag-plan.ts to the live library:
 *   1. create missing categories (Tempo)
 *   2. merges — re-tag every track holding the source tag, then delete it
 *   3. moves / renames — PATCH /tag (tag id stays stable, smartlists safe)
 *   4. deletes — DELETE /tag (removes the tag from all tracks)
 *   5. retire now-empty categories (Mood-old)
 *
 * DRY-RUN by default: prints the full action list and touches nothing.
 * Run with --execute to apply. Take a Lexicon backup first.
 *
 * Usage: npx tsx scripts/lexicon-tidy/apply-tags.ts [--execute]
 */
import { NEW_CATEGORIES, RETIRE_CATEGORIES, TAG_PLAN } from "./tag-plan.ts";

const LEX = "http://localhost:48624/v1";
const EXECUTE = process.argv.includes("--execute");

interface LexTag {
  id: number;
  categoryId: number;
  label: string;
}
interface LexCategory {
  id: number;
  label: string;
  tags: number[];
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

async function getTagData(): Promise<{ categories: LexCategory[]; tags: LexTag[] }> {
  const d = await api("GET", "/tags");
  return d.data ?? d;
}

async function getAllTracks(): Promise<Array<{ id: number; tags: number[] }>> {
  const all: Array<{ id: number; tags: number[] }> = [];
  let offset = 0;
  for (;;) {
    const d = await api("GET", `/tracks?limit=500&offset=${offset}`);
    const tracks = (d.data?.tracks ?? []) as Array<{ id: number; tags?: number[] }>;
    if (tracks.length === 0) break;
    for (const t of tracks) all.push({ id: t.id, tags: t.tags ?? [] });
    if (tracks.length < 500) break;
    offset += 500;
  }
  return all;
}

function act(msg: string): void {
  console.log(`${EXECUTE ? "APPLY " : "DRY   "} ${msg}`);
}

async function main() {
  const { categories, tags } = await getTagData();
  const tagById = new Map(tags.map((t) => [t.id, t]));
  const catByLabel = new Map(categories.map((c) => [c.label, c]));
  let ops = 0;

  // 1. ensure new categories
  for (const c of NEW_CATEGORIES) {
    if (catByLabel.has(c.label)) continue;
    act(`create category "${c.label}" (${c.color})`);
    ops++;
    if (EXECUTE) {
      const created = await api("POST", "/tag-category", { label: c.label, color: c.color });
      catByLabel.set(c.label, { id: created.id, label: c.label, tags: [] });
    } else {
      catByLabel.set(c.label, { id: -1, label: c.label, tags: [] });
    }
  }

  // 2. merges — needs the track list once
  const merges = Object.entries(TAG_PLAN)
    .map(([id, a]) => ({ id: Number(id), a }))
    .filter((x): x is { id: number; a: { action: "merge"; intoTagId: number; reason: string } } => x.a.action === "merge")
    .filter((x) => tagById.has(x.id));
  if (merges.length) {
    const tracks = await getAllTracks();
    for (const { id, a } of merges) {
      const src = tagById.get(id)!;
      const dst = tagById.get(a.intoTagId);
      if (!dst) throw new Error(`merge target #${a.intoTagId} for #${id} missing`);
      const affected = tracks.filter((t) => t.tags.includes(id));
      act(`merge tag "${src.label}" (#${id}) → "${dst.label}" (#${a.intoTagId}): retag ${affected.length} track(s), then delete #${id}`);
      ops++;
      if (EXECUTE) {
        for (const t of affected) {
          const newTags = [...new Set(t.tags.map((x) => (x === id ? a.intoTagId : x)))];
          await api("PATCH", "/track", { id: t.id, edits: { tags: newTags } });
        }
        await api("DELETE", "/tag", { id });
        tagById.delete(id);
      }
    }
  }

  // 3. moves and renames
  for (const [idStr, a] of Object.entries(TAG_PLAN)) {
    const id = Number(idStr);
    const t = tagById.get(id);
    if (!t) continue;
    if (a.action === "move") {
      const cat = catByLabel.get(a.toCategory);
      if (!cat) throw new Error(`target category "${a.toCategory}" missing (dry-run: would be created above)`);
      if (t.categoryId === cat.id) continue;
      act(`move tag "${t.label}" (#${id}) → category "${a.toCategory}"`);
      ops++;
      if (EXECUTE) await api("PATCH", "/tag", { id, categoryId: cat.id });
    } else if (a.action === "rename") {
      if (t.label === a.newLabel) continue;
      act(`rename tag "${t.label}" (#${id}) → "${a.newLabel}"`);
      ops++;
      if (EXECUTE) await api("PATCH", "/tag", { id, label: a.newLabel });
    }
  }

  // 4. deletes
  for (const [idStr, a] of Object.entries(TAG_PLAN)) {
    const id = Number(idStr);
    if (a.action !== "delete" || !tagById.has(id)) continue;
    act(`delete tag "${tagById.get(id)!.label}" (#${id}) — ${a.reason}`);
    ops++;
    if (EXECUTE) {
      await api("DELETE", "/tag", { id });
      tagById.delete(id);
    }
  }

  // 5. retire empty categories
  const after = EXECUTE ? await getTagData() : null;
  for (const label of RETIRE_CATEGORIES) {
    const cat = (after?.categories ?? categories).find((c) => c.label === label);
    if (!cat) continue;
    if (EXECUTE) {
      const remaining = after!.tags.filter((t) => t.categoryId === cat.id);
      if (remaining.length) {
        console.log(`SKIP   category "${label}" not empty (${remaining.map((t) => t.label).join(", ")}) — not deleted`);
        continue;
      }
    }
    act(`delete now-empty category "${label}" (#${cat.id})`);
    ops++;
    if (EXECUTE) await api("DELETE", "/tag-category", { id: cat.id });
  }

  console.log(`\n${EXECUTE ? "Applied" : "Would apply"} ${ops} operation(s).`);
  if (!EXECUTE) console.log("Dry run only — re-run with --execute after Lexicon backup + sign-off.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
