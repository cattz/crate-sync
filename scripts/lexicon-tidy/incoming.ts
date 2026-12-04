/**
 * Phase 4 executor for the Lexicon tidy-up (bean bg74): Incoming folder.
 *
 * QUARANTINES (moves, never deletes) into ~/Music/Lexicon/Temp/tidy-20260803/
 * preserving relative paths:
 *   - junk: *.incomplete, _index.yml/_index.csv sidecars, .DS_Store,
 *     and any non-audio file that is not in the Lexicon library
 *     (extensionless partial downloads)
 *   - with --dupes: unimported audio whose artist–title matches a library
 *     track (likely re-downloads) — review the report first
 * Genuinely-new unimported audio is always left in place for Lexicon import.
 * Finally removes empty directories.
 *
 * Writes a reconciliation report for the unimported audio files.
 *
 * DRY-RUN by default; --execute to apply.
 * Usage: npx tsx scripts/lexicon-tidy/incoming.ts [--execute] [--dupes]
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative } from "node:path";

const LEX = "http://localhost:48624/v1";
const EXECUTE = process.argv.includes("--execute");
const QUARANTINE_DUPES = process.argv.includes("--dupes");

const INCOMING = join(homedir(), "Music/Lexicon/Incoming");
const QUARANTINE = join(homedir(), "Music/Lexicon/Temp/tidy-20260803");
const REPORT = "data/lexicon-audit-20260803/incoming-report.md";

const AUDIO_EXT = new Set([".mp3", ".flac", ".opus", ".m4a", ".wav", ".aiff", ".aif", ".ogg", ".aac"]);

function normPath(p: string): string {
  let s = p.normalize("NFC");
  if (s.startsWith("/Volumes/Macintosh HD/")) s = s.slice("/Volumes/Macintosh HD".length);
  return s;
}

function normText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s*&\s*/g, " and ")
    .replace(/\(feat[^)]*\)/g, "")
    .replace(/feat\..*$/, "")
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function getLibrary(): Promise<Array<{ id: number; artist: string; title: string; location: string }>> {
  const all: Array<{ id: number; artist: string; title: string; location: string }> = [];
  let offset = 0;
  for (;;) {
    const res = await fetch(`${LEX}/tracks?limit=500&offset=${offset}`);
    const d = (await res.json()) as any;
    const tracks = (d.data?.tracks ?? []) as Array<{ id: number; artist: string; title: string; location: string }>;
    if (tracks.length === 0) break;
    all.push(...tracks);
    if (tracks.length < 500) break;
    offset += 500;
  }
  return all;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function act(msg: string): void {
  console.log(`${EXECUTE ? "APPLY " : "DRY   "} ${msg}`);
}

function quarantine(file: string, reason: string): void {
  const rel = relative(INCOMING, file);
  act(`quarantine [${reason}] ${rel}`);
  if (!EXECUTE) return;
  const dest = join(QUARANTINE, rel);
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(file, dest);
}

async function main() {
  if (!existsSync(INCOMING)) throw new Error(`${INCOMING} does not exist`);
  const library = await getLibrary();
  const locations = new Set(library.map((t) => normPath(t.location)));
  const byArtistTitle = new Map<string, { id: number; artist: string; title: string; location: string }>();
  for (const t of library) byArtistTitle.set(`${normText(t.artist)} - ${normText(t.title)}`, t);

  const files = walk(INCOMING);
  let junk = 0;
  const unimportedAudio: Array<{ file: string; match?: { id: number; artist: string; title: string; location: string } }> = [];

  for (const file of files) {
    const name = basename(file);
    const ext = extname(name).toLowerCase();
    const inLibrary = locations.has(normPath(file));
    if (inLibrary) continue;

    if (name === ".DS_Store" || name.startsWith("_index.") || ext === ".incomplete") {
      quarantine(file, name === ".DS_Store" ? "dsstore" : ext === ".incomplete" ? "incomplete" : "sidecar");
      junk++;
    } else if (!AUDIO_EXT.has(ext)) {
      quarantine(file, "partial/non-audio");
      junk++;
    } else {
      // unimported audio — try artist–title match against the library
      const base = basename(name, ext);
      const idx = base.indexOf(" - ");
      const key = idx > 0 ? `${normText(base.slice(0, idx))} - ${normText(base.slice(idx + 3))}` : null;
      const match = key ? byArtistTitle.get(key) : undefined;
      unimportedAudio.push({ file, match });
      if (match && QUARANTINE_DUPES) {
        quarantine(file, `dupe of #${match.id}`);
      }
    }
  }

  // reconciliation report
  const lines: string[] = [];
  lines.push("# Incoming Reconciliation — Unimported Audio Files");
  lines.push("");
  const dupes = unimportedAudio.filter((u) => u.match);
  const fresh = unimportedAudio.filter((u) => !u.match);
  lines.push(`${unimportedAudio.length} unimported audio files: ${dupes.length} likely duplicates ` +
    `(artist–title already in library), ${fresh.length} genuinely new (left for Lexicon import).`);
  lines.push("");
  lines.push("## Likely duplicates (quarantined with --dupes)");
  lines.push("");
  lines.push("| File | Matches library track | Location of existing copy |");
  lines.push("|------|----------------------|---------------------------|");
  for (const u of dupes)
    lines.push(`| ${relative(INCOMING, u.file)} | #${u.match!.id} ${u.match!.artist} - ${u.match!.title} | ${normPath(u.match!.location)} |`);
  lines.push("");
  lines.push("## Genuinely new (no action — import via Lexicon)");
  lines.push("");
  for (const u of fresh) lines.push(`- ${relative(INCOMING, u.file)}`);
  lines.push("");
  writeFileSync(REPORT, lines.join("\n"));

  // remove empty dirs (bottom-up)
  const dirs = new Set(files.map((f) => dirname(f)));
  const sorted = [...dirs].sort((a, b) => b.length - a.length);
  for (const d of sorted) {
    if (d === INCOMING) continue;
    try {
      if (EXECUTE && readdirSync(d).length === 0) {
        act(`remove empty folder ${relative(INCOMING, d)}`);
        rmdirSync(d);
      }
    } catch {
      /* not empty or gone */
    }
  }

  console.log(`\nJunk quarantined: ${junk}. Unimported audio: ${unimportedAudio.length} ` +
    `(${dupes.length} likely dupes${QUARANTINE_DUPES ? ", quarantined" : ", NOT touched — use --dupes"}; ${fresh.length} new).`);
  console.log(`Report: ${REPORT}`);
  if (!EXECUTE) console.log("Dry run only — re-run with --execute to quarantine.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
