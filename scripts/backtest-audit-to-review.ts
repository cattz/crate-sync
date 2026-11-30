/**
 * Send placed files that the audio evidence contradicts to the Review page
 * (bg88/bg92). Reads a snapshot's files.jsonl; touches no audio file.
 *
 *   pnpm exec tsx scripts/backtest-audit-to-review.ts [--snapshot DIR] [--execute]
 *
 * Dry run by default. With --execute, for each placed download whose audio
 * identifies another recording it upserts a pending spotify→soulseek match
 * (method "placed", the same shape library_verify writes). A match a human
 * already confirmed or rejected is left alone. When the live fingerprint rule
 * itself says "contradicted" (title AND artist differ) the download's verdict
 * is also set to failed/fingerprint; a same-title-other-artist case keeps its
 * verdict, since that can be an alias the matcher does not know.
 */
import Database from "better-sqlite3";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import { getDb } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { readJsonl, type CorpusTrack, type TruthRow } from "../src/matching/backtest/corpus.js";
import {
  audioTruth,
  linkEvidence,
  type FileEvidence,
  type PlacedFile,
} from "../src/matching/backtest/evidence.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const execute = process.argv.includes("--execute");
const root = resolve("data/backtest");
const dir = arg("--snapshot")
  ? resolve(arg("--snapshot")!)
  : join(root, readdirSync(root).filter((d) => /^\d{8}$/.test(d)).sort().pop()!);

const tracks: CorpusTrack[] = [];
for await (const t of readJsonl<CorpusTrack>(join(dir, "tracks.jsonl"))) tracks.push(t);
const truth: TruthRow[] = [];
for await (const t of readJsonl<TruthRow>(join(dir, "truth.jsonl"))) truth.push(t);
const files: FileEvidence[] = [];
for await (const f of readJsonl<FileEvidence>(join(dir, "files.jsonl"))) files.push(f);

const snap = new Database(join(dir, "crate-sync.db"), { readonly: true, fileMustExist: true });
const placed = snap
  .prepare(`SELECT track_id AS trackId, source_key AS sourceKey, file_path AS filePath FROM downloads WHERE source_id = 'soulseek'`)
  .all() as PlacedFile[];
snap.close();

const trackIndex = new Map(tracks.map((t) => [t.id, t]));
const before = new Map(truth.map((r) => [`${r.trackId}\u0000${r.fileKey}`, r]));
const db = getDb();

const counts = { contradicted: 0, sent: 0, goneFromDb: 0, fileMissing: 0, humanDecided: 0, alreadyPending: 0 };

for (const link of linkEvidence(files, placed, truth)) {
  const track = trackIndex.get(link.trackId);
  if (!track) continue;
  const audio = audioTruth(link, track);
  const was = before.get(`${link.trackId}\u0000${link.fileKey}`);
  if (!audio || audio.verdict !== "bad" || !was?.kind.startsWith("placed:")) continue;
  counts.contradicted++;

  const dl = db
    .select()
    .from(schema.downloads)
    .where(
      and(
        eq(schema.downloads.trackId, link.trackId),
        eq(schema.downloads.sourceKey, link.fileKey),
        eq(schema.downloads.status, "done"),
      ),
    )
    .get();
  if (!dl?.filePath) {
    counts.goneFromDb++;
    continue;
  }
  if (!existsSync(dl.filePath)) {
    counts.fileMissing++;
    continue;
  }

  const existing = db
    .select()
    .from(schema.matches)
    .where(
      and(
        eq(schema.matches.sourceType, "spotify"),
        eq(schema.matches.sourceId, dl.trackId),
        eq(schema.matches.targetType, "soulseek"),
        eq(schema.matches.targetId, dl.id),
      ),
    )
    .get();
  if (existing && existing.status !== "pending") {
    counts.humanDecided++;
    continue;
  }
  if (existing) counts.alreadyPending++;

  const strong = audio.kind === "audio:contradicted";
  const reason = `${audio.reason ?? "Audio identifies another recording"}${strong ? "" : " (same title, other artist: may be an alias)"}`;
  const detail = dl.verifyDetail ? JSON.parse(dl.verifyDetail) : {};
  const tags = link.evidence.tags;
  const targetMeta = JSON.stringify({
    title: tags?.title ?? detail.winner?.title ?? "",
    artist: tags?.artist ?? detail.winner?.artist ?? "",
    album: tags?.album ?? detail.winner?.album,
    durationMs: link.evidence.durationMs,
    filePath: dl.filePath,
    verifyStatus: strong ? "failed" : (dl.verifyStatus ?? "suspect"),
    verifyReason: reason,
    fingerprint: { status: "contradicted", detail: reason },
  });

  console.log(`${execute ? "review" : "would review"}  ${track.artist} - ${track.title}  ←  ${dl.filePath}  [${reason}]`);
  counts.sent++;
  if (!execute) continue;

  if (strong) {
    db.update(schema.downloads)
      .set({
        verifyStatus: "failed",
        verifyMethod: "fingerprint",
        verifyDetail: JSON.stringify({ ...detail, reason }),
        verifiedAt: Date.now(),
      })
      .where(eq(schema.downloads.id, dl.id))
      .run();
  }
  db.insert(schema.matches)
    .values({
      sourceType: "spotify",
      sourceId: dl.trackId,
      targetType: "soulseek",
      targetId: dl.id,
      score: dl.verifyScore ?? 0,
      confidence: "review",
      method: "placed",
      status: "pending",
      targetMeta,
      breakdown: detail.breakdown ? JSON.stringify(detail.breakdown) : undefined,
      parkedAt: Date.now(),
    })
    .onConflictDoUpdate({
      target: [
        schema.matches.sourceType,
        schema.matches.sourceId,
        schema.matches.targetType,
        schema.matches.targetId,
      ],
      set: { targetMeta, updatedAt: Date.now() },
    })
    .run();
}

console.log(`\n${execute ? "Done" : "Dry run (add --execute to write)"}:`, counts);
