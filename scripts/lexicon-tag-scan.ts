/**
 * READ-ONLY scan: for every track in the Lexicon library, compare the
 * filename ("Artist - Title.ext") against the file's embedded tags.
 * Flags: missing tags, artist mismatch, title mismatch.
 * Writes a CSV report; touches nothing.
 *
 * Usage: npx tsx scripts/lexicon-tag-scan.ts [output.csv]
 *        mise run tag-scan
 * Requires Lexicon running (localhost:48624).
 */
import { parseFile } from "music-metadata";
import { existsSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { basename, extname } from "node:path";

const LEX = "http://localhost:48624/v1";

function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s*&\s*/g, " and ")
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Cheap similarity: token overlap + containment. */
function sim(a: string, b: string): number {
  const na = norm(a);
  const nb = norm(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.85;
  const ta = new Set(na.split(" "));
  const tb = new Set(nb.split(" "));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

function parseFilename(path: string): { artist: string; title: string } | null {
  const base = basename(path, extname(path));
  // strip leading track numbers "01 - ", "01. "
  const cleaned = base.replace(/^\d{1,3}\s*[-._]+\s*/, "").trim();
  const idx = cleaned.indexOf(" - ");
  if (idx <= 0) return null; // no artist in filename — can't compare
  return { artist: cleaned.slice(0, idx).trim(), title: cleaned.slice(idx + 3).trim() };
}

async function getAllTracks(): Promise<Array<{ id: number; title: string; artist: string; location: string }>> {
  const all: Array<{ id: number; title: string; artist: string; location: string }> = [];
  let offset = 0;
  for (;;) {
    const res = await fetch(`${LEX}/tracks?limit=500&offset=${offset}`);
    const d = (await res.json()) as { data?: { tracks?: unknown[]; total?: number } };
    const tracks = (d.data?.tracks ?? []) as Array<{ id: number; title: string; artist: string; location: string }>;
    if (tracks.length === 0) break;
    all.push(...tracks.map((t) => ({ id: t.id, title: t.title ?? "", artist: t.artist ?? "", location: t.location ?? "" })));
    offset += tracks.length;
    if (offset >= (d.data?.total ?? 0)) break;
  }
  return all;
}

const AUDIO = new Set([".mp3", ".flac", ".m4a", ".aac", ".ogg", ".wav", ".aiff"]);

async function main() {
  const tracks = await getAllTracks();
  console.log(`lexicon tracks: ${tracks.length}`);

  type Row = {
    id: number; severity: string; location: string;
    fnArtist: string; fnTitle: string;
    tagArtist: string; tagTitle: string;
    artistSim: number; titleSim: number;
  };
  const rows: Row[] = [];
  let scanned = 0, noPattern = 0, missingFile = 0, unreadable = 0;

  for (const t of tracks) {
    if (!t.location || !AUDIO.has(extname(t.location).toLowerCase())) continue;
    if (!existsSync(t.location)) { missingFile++; continue; }
    const fn = parseFilename(t.location);
    if (!fn) { noPattern++; continue; }

    let tagArtist = "", tagTitle = "";
    try {
      const meta = await parseFile(t.location, { duration: false, skipCovers: true });
      tagArtist = meta.common.artist ?? "";
      tagTitle = meta.common.title ?? "";
    } catch { unreadable++; continue; }
    scanned++;
    if (scanned % 500 === 0) console.log(`scanned ${scanned}...`);

    const aSim = sim(fn.artist, tagArtist);
    const tSim = sim(fn.title, tagTitle);

    let severity: string | null = null;
    if (!tagArtist && !tagTitle) severity = "no-tags";
    else if (!tagArtist) severity = "no-artist-tag";
    else if (!tagTitle) severity = "no-title-tag";
    else if (aSim < 0.4 && tSim < 0.4) severity = "MISMATCH-both";
    else if (aSim < 0.4) severity = "MISMATCH-artist";
    else if (tSim < 0.4) severity = "MISMATCH-title";
    if (severity) {
      rows.push({ id: t.id, severity, location: t.location, fnArtist: fn.artist, fnTitle: fn.title, tagArtist, tagTitle, artistSim: aSim, titleSim: tSim });
    }
  }

  const order = ["MISMATCH-both", "MISMATCH-artist", "MISMATCH-title", "no-tags", "no-artist-tag", "no-title-tag"];
  rows.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));

  const csv = ["severity,lexicon_id,filename_artist,filename_title,tag_artist,tag_title,artist_sim,title_sim,location"]
    .concat(rows.map((r) => [r.severity, r.id, r.fnArtist, r.fnTitle, r.tagArtist, r.tagTitle, r.artistSim.toFixed(2), r.titleSim.toFixed(2), r.location]
      .map((v) => `"${String(v).replaceAll('"', '""')}"`).join(",")))
    .join("\n");
  const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const out = process.argv[2] ?? `${process.env.HOME}/Backups/crate-sync/lexicon-tag-scan-${stamp}.csv`;
  writeFileSync(out, csv);

  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.severity] = (counts[r.severity] ?? 0) + 1;
  console.log(JSON.stringify({ scanned, flagged: rows.length, counts, noArtistPatternInFilename: noPattern, missingFile, unreadable, report: out }, null, 2));
}

main();
