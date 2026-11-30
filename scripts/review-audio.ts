/**
 * Audio check of the pending Lexicon review proposals (bg88): fingerprint the
 * Lexicon file behind each proposal and compare what AcoustID identifies with
 * the Spotify track. By default reads only (app DB, Lexicon API, audio files)
 * and writes its own cache and a CSV under data/backtest/.
 *
 *   pnpm exec tsx scripts/review-audio.ts [--limit N] [--no-network] [--execute]
 *
 * --execute also stores the audio verdict on each pending proposal
 * (target_meta.fingerprint) so the Review page can badge and filter by it.
 * It never confirms or rejects anything.
 *
 * Resumable: evidence is appended to data/backtest/review-files.jsonl and
 * files already there (same path, size, mtime) are skipped.
 */
import Database from "better-sqlite3";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { LexiconService } from "../src/services/lexicon-service.js";
import { readJsonl, type CorpusTrack } from "../src/matching/backtest/corpus.js";
import { createEvidenceCollector } from "../src/matching/backtest/collect.js";
import { audioTruth, recordingsOf, type FileEvidence } from "../src/matching/backtest/evidence.js";
import { parseVersion, versionFactor } from "../src/matching/version.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const limit = arg("--limit") ? Number(arg("--limit")) : Infinity;
const config = loadConfig();
const root = resolve("data/backtest");
const cachePath = join(root, "review-files.jsonl");
const isrcCachePath = join(root, "review-isrcs.json");
const csvPath = join(root, "review-audio.csv");

interface Pending {
  matchId: string;
  trackId: string;
  lexiconId: string;
  score: number;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number;
  isrc: string | null;
  targetMeta: string | null;
}
const db = new Database(resolve(arg("--db") ?? "data/crate-sync.db"), { readonly: true, fileMustExist: true });
db.pragma("busy_timeout = 20000");
const pending = db
  .prepare(
    `SELECT m.id AS matchId, m.source_id AS trackId, m.target_id AS lexiconId, m.score,
            t.title, t.artist, t.album, t.duration_ms AS durationMs, t.isrc, m.target_meta AS targetMeta
       FROM matches m JOIN tracks t ON t.id = m.source_id
      WHERE m.status = 'pending' AND m.source_type = 'spotify' AND m.target_type = 'lexicon'`,
  )
  .all() as Pending[];
db.close();

const lexicon = new Map((await new LexiconService(config.lexicon).getTracks()).map((t) => [t.id, t]));

const cache = new Map<string, FileEvidence>();
for await (const row of readJsonl<FileEvidence>(cachePath)) cache.set(`${row.path}\u0000${row.size}\u0000${row.mtimeMs}`, row);
const isrcCache: Record<string, string[]> = existsSync(isrcCachePath) ? JSON.parse(readFileSync(isrcCachePath, "utf8")) : {};
const collector = createEvidenceCollector({
  acoustidApiKey: config.verification?.acoustidApiKey ?? "",
  fpcalcPath: config.verification?.fpcalcPath ?? "fpcalc",
  network: !process.argv.includes("--no-network"),
  isrcCache,
});

const csv = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const lines = ["verdict,kind,score,spotify_artist,spotify_title,lexicon_artist,lexicon_title,duration_diff_s,audio_says,detail,match_id,lexicon_path"];
const counts: Record<string, number> = {};
const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
/** Same recording only when the lengths agree; otherwise it is another version. */
const SAME_LENGTH_S = 10;
const verdicts = new Map<string, { status: string; recording?: { artist: string; title: string }; detail?: string }>();
let collected = 0;
let failedLookups = 0;

for (const p of pending) {
  const lex = lexicon.get(p.lexiconId);
  const meta = p.targetMeta ? JSON.parse(p.targetMeta) : {};
  const out = (verdict: string, kind: string, ev?: FileEvidence, detail = "") => {
    bump(kind);
    const says = ev
      ? recordingsOf(ev).slice(0, 2).map((r) => `${r.artists?.map((a) => a.name).join(", ") ?? "?"} - ${r.title ?? "?"}`).join(" | ")
      : "";
    const diff = ev?.durationMs != null ? ((ev.durationMs - p.durationMs) / 1000).toFixed(0) : "";
    if (ev) {
      const top = recordingsOf(ev)[0];
      const recording = top ? { artist: top.artists?.map((a) => a.name).join(", ") ?? "", title: top.title ?? "" } : undefined;
      const off = ev.durationMs != null ? Math.round((ev.durationMs - p.durationMs) / 1000) : undefined;
      if (verdict === "good") {
        const sameLength = off != null && Math.abs(off) <= SAME_LENGTH_S;
        // Title strings agree once remix/live/edit descriptors are stripped;
        // without an ISRC match the version named in the title must agree too
        // ("My Girl (Wyclef Acoustic Remix)" is not the audio of "My Girl").
        const wanted = parseVersion(p.title);
        const sameVersion =
          kind === "audio:isrc" ||
          recordingsOf(ev).some((r) => r.title && versionFactor(wanted, parseVersion(r.title)) >= 0.95);
        const same = sameLength && sameVersion;
        const why = !sameVersion
          ? `no identified recording is the ${wanted.kind || "plain"} version`
          : `the file is ${off == null ? "of unknown length" : `${Math.abs(off)} s ${off > 0 ? "longer" : "shorter"}`}`;
        if (!same) verdict = "version";
        verdicts.set(p.matchId, {
          status: same ? "confirmed" : "version",
          recording,
          detail: same
            ? `Audio identifies as the same recording${kind === "audio:isrc" ? " (ISRC match)" : ""}`
            : `Audio identifies as the same song, but ${why}${says ? `: ${says}` : ""}`,
        });
      } else if (verdict === "bad") {
        verdicts.set(p.matchId, {
          status: "contradicted",
          recording,
          detail: `${detail || "Audio identifies another recording"}${kind === "audio:other-artist" ? " (same title, other artist: may be an alias)" : ""}`,
        });
      } else if (ev.readable) {
        verdicts.set(p.matchId, { status: "inconclusive", recording });
      }
    }
    lines.push(
      [verdict, kind, p.score.toFixed(3), p.artist, p.title, lex?.artist ?? meta.artist, lex?.title ?? meta.title, diff, says, detail, p.matchId, lex?.filePath]
        .map(csv)
        .join(","),
    );
  };

  if (!lex?.filePath) { out("", "not-in-lexicon"); continue; }
  if (!existsSync(lex.filePath)) { out("", "file-missing"); continue; }
  const stat = statSync(lex.filePath);
  const key = `${lex.filePath}\u0000${stat.size}\u0000${stat.mtimeMs}`;
  let ev = cache.get(key);
  if (!ev) {
    if (collected >= limit) { out("", "not-collected"); continue; }
    const { row } = await collector.collect(lex.filePath, "lexicon", stat);
    if (!row) { failedLookups++; out("", "lookup-failed"); continue; }
    ev = row;
    cache.set(key, ev);
    appendFileSync(cachePath, JSON.stringify(ev) + "\n");
    collected++;
    if (collected % 25 === 0) {
      writeFileSync(isrcCachePath, JSON.stringify(isrcCache));
      console.log(`  ${collected} files fingerprinted`);
    }
  }

  const track: CorpusTrack = { id: p.trackId, title: p.title, artist: p.artist, album: p.album ?? undefined, durationMs: p.durationMs, isrc: p.isrc ?? undefined };
  const truth = audioTruth({ trackId: p.trackId, fileKey: p.lexiconId, evidence: ev }, track);
  if (truth) out(truth.verdict, truth.kind, ev, truth.reason ?? "");
  else out("", !ev.readable ? "unreadable" : recordingsOf(ev).length === 0 ? "not-identified" : "identified-undecided", ev);
}

writeFileSync(isrcCachePath, JSON.stringify(isrcCache));
writeFileSync(csvPath, lines.join("\n") + "\n");
if (process.argv.includes("--execute")) {
  const rw = new Database(resolve(arg("--db") ?? "data/crate-sync.db"), { fileMustExist: true });
  rw.pragma("busy_timeout = 20000");
  const read = rw.prepare(`SELECT target_meta AS m FROM matches WHERE id = ? AND status = 'pending'`);
  const write = rw.prepare(`UPDATE matches SET target_meta = ? WHERE id = ? AND status = 'pending'`);
  let stored = 0;
  rw.transaction(() => {
    for (const [matchId, fingerprint] of verdicts) {
      const row = read.get(matchId) as { m: string | null } | undefined;
      if (!row) continue;
      write.run(JSON.stringify({ ...(row.m ? JSON.parse(row.m) : {}), fingerprint }), matchId);
      stored++;
    }
  })();
  rw.close();
  console.log(`Stored the audio verdict on ${stored} pending proposals.`);
}

console.log(`\n${pending.length} pending proposals; ${collected} newly fingerprinted, ${failedLookups} lookups failed (re-run to retry).`);
console.table(counts);
console.log(`→ ${csvPath}`);
