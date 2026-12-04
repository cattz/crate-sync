/**
 * READ-ONLY tag audit for the Lexicon tidy-up (bean bg74).
 *
 * Fetches live tags + tracks from the Lexicon API, computes per-tag usage,
 * reads smartlist tag dependencies straight from Lexicon's main.db
 * (read-only), cross-checks everything against the decision table in
 * tag-plan.ts, and writes a markdown report for sign-off.
 *
 * Usage: npx tsx scripts/lexicon-tidy/audit.ts [report.md]
 * Requires Lexicon running (localhost:48624). Touches nothing.
 */
import Database from "better-sqlite3";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { NEW_CATEGORIES, RETIRE_CATEGORIES, SMARTLISTS_TO_DELETE, TAG_PLAN, type TagAction } from "./tag-plan.ts";

const LEX = "http://localhost:48624/v1";
const LEXICON_DB = join(homedir(), "Library/Application Support/lexicon/main.db");

interface LexTag {
  id: number;
  categoryId: number;
  label: string;
}
interface LexCategory {
  id: number;
  label: string;
  color: string | null;
  tags: number[];
}

async function getJson(path: string): Promise<any> {
  const res = await fetch(`${LEX}${path}`);
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  return res.json();
}

async function getTagData(): Promise<{ categories: LexCategory[]; tags: LexTag[] }> {
  const d = await getJson("/tags");
  return d.data ?? d;
}

async function getTagUsage(): Promise<Map<number, number>> {
  const usage = new Map<number, number>();
  let offset = 0;
  for (;;) {
    const d = await getJson(`/tracks?limit=500&offset=${offset}`);
    const tracks = (d.data?.tracks ?? []) as Array<{ tags?: number[] }>;
    if (tracks.length === 0) break;
    for (const t of tracks) for (const id of t.tags ?? []) usage.set(id, (usage.get(id) ?? 0) + 1);
    if (tracks.length < 500) break;
    offset += 500;
  }
  return usage;
}

/** tagId → smartlist names that reference it (read-only peek at Lexicon's DB). */
function getSmartlistTagRefs(): Map<number, string[]> {
  const refs = new Map<number, string[]>();
  const db = new Database(LEXICON_DB, { readonly: true });
  try {
    const rows = db.prepare("SELECT id, name, smartlist FROM Playlist WHERE type='3'").all() as Array<{
      id: number;
      name: string;
      smartlist: string | null;
    }>;
    for (const row of rows) {
      if (!row.smartlist) continue;
      let cfg: any;
      try {
        cfg = JSON.parse(row.smartlist);
      } catch {
        continue;
      }
      for (const rule of cfg?.rules ?? []) {
        if (rule?.field !== "tags") continue;
        const ids = (rule.values ?? []).flat(Infinity).filter((v: unknown) => typeof v === "number");
        for (const id of ids) {
          const list = refs.get(id) ?? [];
          if (!list.includes(row.name)) list.push(row.name);
          refs.set(id, list);
        }
      }
    }
  } finally {
    db.close();
  }
  return refs;
}

function describe(a: TagAction, tagById: Map<number, LexTag>): string {
  switch (a.action) {
    case "keep":
      return "KEEP";
    case "delete":
      return "DELETE";
    case "rename":
      return `RENAME → "${a.newLabel}"`;
    case "move":
      return `MOVE → ${a.toCategory}`;
    case "merge":
      return `MERGE → ${tagById.get(a.intoTagId)?.label ?? `#${a.intoTagId}`} (#${a.intoTagId})`;
  }
}

async function main() {
  const out = process.argv[2] ?? "data/lexicon-audit-20260803/tag-report.md";
  const { categories, tags } = await getTagData();
  const usage = await getTagUsage();
  const smartRefs = getSmartlistTagRefs();
  const tagById = new Map(tags.map((t) => [t.id, t]));
  const catById = new Map(categories.map((c) => [c.id, c]));

  const planned = new Set(Object.keys(TAG_PLAN).map(Number));
  const unplanned = tags.filter((t) => !planned.has(t.id));
  const stale = [...planned].filter((id) => !tagById.has(id));

  const counts = { keep: 0, delete: 0, rename: 0, move: 0, merge: 0, review: unplanned.length };
  for (const t of tags) {
    const a = TAG_PLAN[t.id];
    if (a) counts[a.action]++;
  }

  const lines: string[] = [];
  lines.push("# Lexicon Tag Tidy-Up — Report for Sign-off");
  lines.push("");
  lines.push(`Generated ${new Date().toISOString().slice(0, 10)} against the live library.`);
  lines.push("");
  lines.push(
    `**Summary:** ${tags.length} tags in ${categories.length} categories — ` +
      `keep ${counts.keep}, delete ${counts.delete}, move ${counts.move}, ` +
      `merge ${counts.merge}, rename ${counts.rename}` +
      (counts.review ? `, **REVIEW ${counts.review} (not in plan — will not be touched)**` : "") +
      ".",
  );
  lines.push("");
  lines.push(`New categories: ${NEW_CATEGORIES.map((c) => c.label).join(", ")}. ` +
    `Retired once empty: ${RETIRE_CATEGORIES.join(", ")}.`);
  lines.push("");
  lines.push("Deleting a tag removes it from all tracks. Moves/renames keep the tag id, so");
  lines.push("smartlists that reference the tag keep working. Merges re-tag every affected");
  lines.push("track before deleting the source tag.");
  lines.push("");

  for (const cat of [...categories].sort((a, b) => a.id - b.id)) {
    const catTags = tags
      .filter((t) => t.categoryId === cat.id)
      .sort((a, b) => (usage.get(b.id) ?? 0) - (usage.get(a.id) ?? 0));
    if (catTags.length === 0) continue;
    lines.push(`## ${cat.label} (${catTags.length} tags)`);
    lines.push("");
    lines.push("| ID | Tag | Uses | Action | Why |");
    lines.push("|---:|-----|-----:|--------|-----|");
    for (const t of catTags) {
      const a = TAG_PLAN[t.id];
      const action = a ? describe(a, tagById) : "**REVIEW**";
      const reason = a ? a.reason : "not covered by plan";
      const smart = smartRefs.get(t.id);
      const smartNote = smart ? ` ⚠ smartlist: ${smart.join(", ")}` : "";
      lines.push(
        `| ${t.id} | ${t.label.replace(/\|/g, "\\|")} | ${usage.get(t.id) ?? 0} | ${action} | ${reason}${smartNote} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Consistency checks");
  lines.push("");
  const problems: string[] = [];
  for (const [idStr, a] of Object.entries(TAG_PLAN)) {
    const id = Number(idStr);
    const t = tagById.get(id);
    if (!t) continue;
    if (a.action === "merge" && !tagById.has(a.intoTagId))
      problems.push(`merge target #${a.intoTagId} for #${id} does not exist`);
    if (a.action === "move" && !categories.some((c) => c.label === a.toCategory) &&
        !NEW_CATEGORIES.some((c) => c.label === a.toCategory))
      problems.push(`move target category "${a.toCategory}" for #${id} does not exist and is not planned`);
    if (a.action === "delete" && smartRefs.has(id)) {
      const blocking = smartRefs.get(id)!.filter((n) => !SMARTLISTS_TO_DELETE.includes(n));
      if (blocking.length)
        problems.push(`deleting #${id} (${t.label}) breaks smartlist(s): ${blocking.join(", ")}`);
    }
  }
  if (stale.length) problems.push(`plan references tag ids no longer live: ${stale.join(", ")}`);
  for (const c of RETIRE_CATEGORIES) {
    const cat = categories.find((x) => x.label === c);
    if (!cat) continue;
    const leftovers = tags.filter((t) => {
      if (t.categoryId !== cat.id) return false;
      const a = TAG_PLAN[t.id];
      return !a || a.action === "keep";
    });
    if (leftovers.length)
      problems.push(`category "${c}" cannot be retired — tags stay behind: ${leftovers.map((t) => t.label).join(", ")}`);
  }
  if (problems.length === 0) lines.push("All checks pass ✔");
  else for (const p of problems) lines.push(`- ⚠ ${p}`);
  lines.push("");

  writeFileSync(out, lines.join("\n"));
  console.log(`Report written to ${out}`);
  console.log(
    `keep=${counts.keep} delete=${counts.delete} move=${counts.move} merge=${counts.merge} rename=${counts.rename} review=${counts.review}`,
  );
  if (problems.length) {
    console.log(`\n${problems.length} consistency problem(s):`);
    for (const p of problems) console.log(`  - ${p}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
