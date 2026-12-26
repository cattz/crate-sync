import { existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { eq, and, desc, inArray, sql } from "drizzle-orm";
import * as schema from "../db/schema.js";
import type { getDb } from "../db/client.js";
import { createLogger } from "../utils/logger.js";
import { fileKey } from "./version-upgrade.js";

const log = createLogger("match-health");

/**
 * Flip confirmed spotify→lexicon matches whose target track no longer exists
 * in Lexicon back to `pending`, so the next lexicon_match run re-matches them
 * (typically to a surviving copy of the same track).
 *
 * Stale confirmed matches are silently poisonous: Lexicon's playlist-tracks
 * API drops dead ids with HTTP 200 (playlists come out empty), tagging fails
 * with TrackNotExist, and the bg59 guard blocks downloads for tracks that
 * are not actually in the library.
 *
 * `liveLexiconIds` is the set of currently-existing Lexicon track ids
 * (normalized to strings) — callers fetch it once via LexiconService.getTracks().
 */
export function revalidateLexiconMatches(
  db: ReturnType<typeof getDb>,
  liveLexiconIds: Set<string>,
): { checked: number; invalidated: number } {
  const confirmed = db
    .select({ id: schema.matches.id, targetId: schema.matches.targetId })
    .from(schema.matches)
    .where(
      and(
        eq(schema.matches.targetType, "lexicon"),
        eq(schema.matches.status, "confirmed"),
      ),
    )
    .all();

  const staleIds = confirmed
    .filter((m) => !liveLexiconIds.has(String(m.targetId)))
    .map((m) => m.id);

  if (staleIds.length > 0) {
    db.update(schema.matches)
      .set({ status: "pending", parkedAt: Date.now() })
      .where(inArray(schema.matches.id, staleIds))
      .run();
    log.info(`Invalidated stale confirmed matches`, {
      checked: confirmed.length,
      invalidated: staleIds.length,
    });
  }

  return { checked: confirmed.length, invalidated: staleIds.length };
}

/**
 * Delete pending spotify→lexicon matches that have been superseded: their
 * target id no longer exists in Lexicon AND their source track already has a
 * confirmed match to a live target.
 *
 * These rows are the leftovers of the invalidate → re-match cycle above: the
 * flipped match keeps its (perfect) score, the re-match confirms the
 * surviving copy under a new id, and the old row would otherwise sit in the
 * Review queue as an unreviewable phantom — confirming it would re-link the
 * dead id (which the next revalidation would flip again), rejecting it would
 * queue a pointless re-download.
 *
 * Deletion, not rejection: the pairing was never wrong — its target vanished.
 * A rejected row would pollute review stats and rejection semantics, and the
 * dead id can never be re-proposed anyway (candidates come from the live
 * library).
 */
export function cleanupSupersededPendingMatches(
  db: ReturnType<typeof getDb>,
  liveLexiconIds: Set<string>,
): { cleaned: number } {
  const pending = db
    .select({
      id: schema.matches.id,
      sourceId: schema.matches.sourceId,
      targetId: schema.matches.targetId,
    })
    .from(schema.matches)
    .where(
      and(
        eq(schema.matches.targetType, "lexicon"),
        eq(schema.matches.status, "pending"),
      ),
    )
    .all();

  const deadPending = pending.filter((m) => !liveLexiconIds.has(String(m.targetId)));
  if (deadPending.length === 0) return { cleaned: 0 };

  const confirmed = db
    .select({
      sourceId: schema.matches.sourceId,
      targetId: schema.matches.targetId,
    })
    .from(schema.matches)
    .where(
      and(
        eq(schema.matches.targetType, "lexicon"),
        eq(schema.matches.status, "confirmed"),
      ),
    )
    .all();

  const sourcesWithLiveConfirmed = new Set(
    confirmed
      .filter((m) => liveLexiconIds.has(String(m.targetId)))
      .map((m) => m.sourceId),
  );

  const superseded = deadPending
    .filter((m) => sourcesWithLiveConfirmed.has(m.sourceId))
    .map((m) => m.id);

  if (superseded.length > 0) {
    db.delete(schema.matches).where(inArray(schema.matches.id, superseded)).run();
    log.info(`Cleaned superseded pending matches (dead target, source re-confirmed)`, {
      deadPending: deadPending.length,
      cleaned: superseded.length,
    });
  }

  return { cleaned: superseded.length };
}

/** One run re-queues at most this many lost downloads; above it, none (bg91). */
export const DEFAULT_MAX_REQUEUE_PER_SWEEP = 25;

/** Lost downloads of one playlist waiting for a manual decision (bg91). */
export interface HeldRequeue {
  /** Null = downloads without a playlist. */
  playlistId: string | null;
  playlistName: string | null;
  /** Held because the run would have re-queued more than the cap. */
  overCap: number;
  /** Held because the download root or the file's folder is missing. */
  storageUnavailable: number;
  /** Where one of the files used to be. */
  samplePath: string | null;
}

export interface ReconcileOptions {
  /** `lexicon.downloadRoot`; when it is missing or empty nothing is re-queued. */
  downloadRoot?: string;
  maxRequeue?: number;
  /** Live Lexicon tracks, to spot files Lexicon lists without a confirmed match. */
  lexiconTracks?: { id: string; filePath: string }[];
  /** Injectable for tests. */
  fileExists?: (path: string) => boolean;
  /** Injectable for tests. The root must also be non-empty (a bare mount point). */
  storageAvailable?: (dir: string, isRoot: boolean) => boolean;
}

export interface ReconcileResult {
  requeued: number;
  awaitingImport: number;
  /** File gone, but Lexicon lists the track under an unconfirmed match. */
  needsReview: number;
  held: HeldRequeue[];
}

type Db = ReturnType<typeof getDb>;

interface LostDownload {
  id: string;
  playlistId: string | null;
  filePath: string | null;
  storageUnavailable: boolean;
}

function isStorageAvailable(dir: string, isRoot: boolean): boolean {
  if (!isRoot) return existsSync(dir);
  try {
    return readdirSync(dir).some((name) => !name.startsWith("."));
  } catch {
    return false;
  }
}

function normalizedFileKey(p: string | null | undefined): string | undefined {
  // macOS paths come back decomposed (NFD), names built from Spotify are NFC
  return fileKey(p)?.normalize("NFC");
}

/** Sort `done` downloads without a live confirmed Lexicon match. Read-only. */
function findLostDownloads(
  db: Db,
  playlistId: string | undefined,
  liveLexiconIds: Set<string>,
  opts: ReconcileOptions,
): { lost: LostDownload[]; awaitingImport: number; needsReview: number; rootAvailable: boolean } {
  const fileExists = opts.fileExists ?? existsSync;
  const storageAvailable = opts.storageAvailable ?? isStorageAvailable;
  const rootAvailable = !opts.downloadRoot || storageAvailable(opts.downloadRoot, true);

  const doneRows = db
    .select({
      id: schema.downloads.id,
      trackId: schema.downloads.trackId,
      playlistId: schema.downloads.playlistId,
      filePath: schema.downloads.filePath,
    })
    .from(schema.downloads)
    .where(
      playlistId != null
        ? and(eq(schema.downloads.playlistId, playlistId), eq(schema.downloads.status, "done"))
        : eq(schema.downloads.status, "done"),
    )
    .all();

  const result = { lost: [] as LostDownload[], awaitingImport: 0, needsReview: 0, rootAvailable };
  if (doneRows.length === 0) return result;

  const lexiconMatches = db
    .select({
      sourceId: schema.matches.sourceId,
      targetId: schema.matches.targetId,
      status: schema.matches.status,
    })
    .from(schema.matches)
    .where(eq(schema.matches.targetType, "lexicon"))
    .all();
  const liveConfirmed = new Set<string>();
  const livePending = new Set<string>();
  const rejected = new Set<string>();
  for (const m of lexiconMatches) {
    if (m.status === "rejected") rejected.add(`${m.sourceId}:${m.targetId}`);
    else if (liveLexiconIds.has(String(m.targetId))) {
      (m.status === "confirmed" ? liveConfirmed : livePending).add(m.sourceId);
    }
  }

  const lexiconIdsByFile = new Map<string, string[]>();
  for (const t of opts.lexiconTracks ?? []) {
    const key = normalizedFileKey(t.filePath);
    if (key) lexiconIdsByFile.set(key, [...(lexiconIdsByFile.get(key) ?? []), String(t.id)]);
  }

  const folders = new Map<string, boolean>();
  const folderAvailable = (filePath: string) => {
    const dir = dirname(filePath);
    if (!folders.has(dir)) folders.set(dir, storageAvailable(dir, false));
    return folders.get(dir)!;
  };

  for (const dl of doneRows) {
    if (liveConfirmed.has(dl.trackId)) continue;

    if (dl.filePath && fileExists(dl.filePath)) {
      result.awaitingImport++;
      continue;
    }

    const listedIds = lexiconIdsByFile.get(normalizedFileKey(dl.filePath) ?? "") ?? [];
    if (livePending.has(dl.trackId) || listedIds.some((id) => !rejected.has(`${dl.trackId}:${id}`))) {
      result.needsReview++;
      continue;
    }

    result.lost.push({
      id: dl.id,
      playlistId: dl.playlistId,
      filePath: dl.filePath,
      storageUnavailable: !rootAvailable || (dl.filePath != null && !folderAvailable(dl.filePath)),
    });
  }

  return result;
}

/** Back to `wishlisted`: fresh retry budget, due now. `filePath` stays as evidence. */
function requeueDownloads(db: Db, rows: LostDownload[]): void {
  db.transaction((tx) => {
    for (const row of rows) {
      tx.update(schema.downloads)
        .set({
          status: "wishlisted",
          wishlistRetries: 0,
          nextRetryAt: Date.now(),
          error: "Re-queued by re-scan: file and Lexicon entry gone",
          completedAt: null,
        })
        .where(eq(schema.downloads.id, row.id))
        .run();
    }
  });
}

function groupHeld(db: Db, rows: LostDownload[]): HeldRequeue[] {
  if (rows.length === 0) return [];
  const names = new Map(
    db
      .select({ id: schema.playlists.id, name: schema.playlists.name })
      .from(schema.playlists)
      .all()
      .map((p) => [p.id, p.name]),
  );
  const groups = new Map<string | null, HeldRequeue>();
  for (const row of rows) {
    let group = groups.get(row.playlistId);
    if (!group) {
      group = {
        playlistId: row.playlistId,
        playlistName: row.playlistId != null ? (names.get(row.playlistId) ?? null) : null,
        overCap: 0,
        storageUnavailable: 0,
        samplePath: null,
      };
      groups.set(row.playlistId, group);
    }
    if (row.storageUnavailable) group.storageUnavailable++;
    else group.overCap++;
    group.samplePath ??= row.filePath;
  }
  return [...groups.values()];
}

/** Number of downloads in a list of holds. */
export function countHeld(held: HeldRequeue[]): number {
  return held.reduce((n, h) => n + h.overCap + h.storageUnavailable, 0);
}

/**
 * Reconcile completed downloads against the live Lexicon library — a
 * single playlist (per-playlist Re-scan) or, when `playlistId` is omitted,
 * every `done` download in the library (bg68's periodic sweep). For done
 * downloads whose track no longer has a live confirmed lexicon match:
 *
 * - file still on disk → leave it (Lexicon re-imports from Incoming; the
 *   next match run re-links it) — counted as awaitingImport. This is the
 *   common case for Lexicon relocating an imported file out of
 *   Incoming/Unknown into its real library structure — nothing is actually
 *   wrong, so it must never be treated as "lost" on filesystem evidence
 *   alone (bg68).
 * - file gone, but Lexicon lists the track (pending match on a live track,
 *   or the same folder + file name) → needs a match review, not a download.
 * - download root or the file's folder gone → storage unavailable, not a
 *   lost file: held for a manual decision (bg91).
 * - file gone → the acquisition is lost; flip the row back to `wishlisted`
 *   so the pipeline re-downloads. More than `maxRequeue` of these in one
 *   run re-queues NONE and holds them all (bg91: 2,051 at once).
 *
 * Held rows stay `done`, so every run re-evaluates them;
 * `releaseHeldRequeues` is the way past a hold.
 */
export function reconcilePlaylistDownloads(
  db: Db,
  playlistId: string | undefined,
  liveLexiconIds: Set<string>,
  opts: ReconcileOptions = {},
): ReconcileResult {
  const maxRequeue = opts.maxRequeue ?? DEFAULT_MAX_REQUEUE_PER_SWEEP;
  const { lost, awaitingImport, needsReview, rootAvailable } = findLostDownloads(db, playlistId, liveLexiconIds, opts);

  const candidates = lost.filter((r) => !r.storageUnavailable);
  const overCap = candidates.length > maxRequeue;
  const heldRows = overCap ? lost : lost.filter((r) => r.storageUnavailable);
  const requeued = overCap ? 0 : candidates.length;

  if (requeued > 0) requeueDownloads(db, candidates);
  const held = groupHeld(db, heldRows);

  const scope = playlistId ?? "all";
  if (requeued > 0 || awaitingImport > 0 || needsReview > 0) {
    log.info(`Reconciled playlist downloads`, { playlistId: scope, requeued, awaitingImport, needsReview });
  }
  if (heldRows.length > 0) {
    log.warn(`Held lost downloads for a manual decision instead of re-queueing them`, {
      playlistId: scope,
      held: heldRows.length,
      overCap: overCap ? candidates.length : 0,
      maxRequeue,
      rootAvailable,
      playlists: held.slice(0, 5).map((h) => h.playlistName),
    });
  }

  return { requeued, awaitingImport, needsReview, held };
}

/**
 * Re-queue held downloads the user approved, ignoring the cap and missing
 * playlist folders. Everything is checked again first, so files that came
 * back and tracks Lexicon now has are left alone. `count` is the number the
 * user saw: a playlist that has lost more since then is refused (`changed`).
 * Nothing is re-queued while the download root itself is unavailable.
 */
export function releaseHeldRequeues(
  db: Db,
  selection: { playlistId: string | null; count: number }[],
  liveLexiconIds: Set<string>,
  opts: ReconcileOptions = {},
): { requeued: number; changed: (string | null)[]; rootUnavailable: boolean } {
  if (selection.length === 0) return { requeued: 0, changed: [], rootUnavailable: false };

  const { lost, rootAvailable } = findLostDownloads(db, undefined, liveLexiconIds, opts);
  if (!rootAvailable) return { requeued: 0, changed: [], rootUnavailable: true };

  const approved: LostDownload[] = [];
  const changed: (string | null)[] = [];
  for (const [playlistId, count] of new Map(selection.map((s) => [s.playlistId, s.count]))) {
    const rows = lost.filter((r) => r.playlistId === playlistId);
    if (rows.length > count) changed.push(playlistId);
    else approved.push(...rows);
  }

  if (approved.length > 0) requeueDownloads(db, approved);
  log.info(`Released held re-queues`, { requeued: approved.length, playlists: selection.length, changed: changed.length });
  return { requeued: approved.length, changed, rootUnavailable: false };
}

export interface HeldReport {
  checkedAt: number | null;
  held: HeldRequeue[];
  needsReview: number;
}

/** What the last library-wide sweep held, from its `wishlist_run` result; null if none ran. */
export function latestHeldReport(db: Db): HeldReport | null {
  const job = db
    .select({ result: schema.jobs.result, completedAt: schema.jobs.completedAt })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.type, "wishlist_run"),
        eq(schema.jobs.status, "done"),
        // Absent when the sweep was skipped (Lexicon unreachable)
        sql`json_extract(${schema.jobs.result}, '$.reconcileHeld') IS NOT NULL`,
      ),
    )
    .orderBy(desc(schema.jobs.completedAt))
    .limit(1)
    .get();
  if (!job?.result) return null;
  const result = JSON.parse(job.result) as { reconcileHeld: HeldRequeue[]; reconcileNeedsReview?: number };
  return { checkedAt: job.completedAt, held: result.reconcileHeld, needsReview: result.reconcileNeedsReview ?? 0 };
}

/** Whether the last sweep held anything, so the scheduler keeps re-checking it. */
export function hasHeldDownloads(db: Db): boolean {
  return countHeld(latestHeldReport(db)?.held ?? []) > 0;
}

/** `health:check` flags for the last sweep. */
export function heldRequeueFlags(report: HeldReport | null): { level: "WARN" | "CRITICAL"; message: string }[] {
  const flags: { level: "WARN" | "CRITICAL"; message: string }[] = [];
  if (!report) return flags;
  const held = countHeld(report.held);
  if (held > 0) {
    const noStorage = report.held.reduce((n, h) => n + h.storageUnavailable, 0);
    flags.push({
      level: "CRITICAL",
      message: `${held} lost download(s) in ${report.held.length} playlist(s) held instead of re-queued (${noStorage} with their folder or the download root missing) — check the storage, then decide under "Held re-queues" on the Wishlist page (bg91)`,
    });
  }
  if (report.needsReview > 0) {
    flags.push({
      level: "WARN",
      message: `${report.needsReview} "done" download(s) lost their file but Lexicon still lists the track — they need a match review, not a new download (bg91)`,
    });
  }
  return flags;
}
