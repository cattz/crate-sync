import { existsSync } from "node:fs";
import { eq, and, inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import type { getDb } from "../db/client.js";
import { createLogger } from "../utils/logger.js";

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
 * - file gone → the acquisition is lost; flip the row back to `wishlisted`
 *   (fresh retry budget, due immediately) so the pipeline re-downloads.
 *
 * fileExists is injectable for tests.
 */
export function reconcilePlaylistDownloads(
  db: ReturnType<typeof getDb>,
  playlistId: string | undefined,
  liveLexiconIds: Set<string>,
  fileExists: (p: string) => boolean = existsSync,
): { requeued: number; awaitingImport: number } {
  const doneRows = db
    .select({
      id: schema.downloads.id,
      trackId: schema.downloads.trackId,
      filePath: schema.downloads.filePath,
    })
    .from(schema.downloads)
    .where(
      playlistId != null
        ? and(eq(schema.downloads.playlistId, playlistId), eq(schema.downloads.status, "done"))
        : eq(schema.downloads.status, "done"),
    )
    .all();

  if (doneRows.length === 0) return { requeued: 0, awaitingImport: 0 };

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

  let requeued = 0;
  let awaitingImport = 0;

  for (const dl of doneRows) {
    if (sourcesWithLiveConfirmed.has(dl.trackId)) continue;

    if (dl.filePath && fileExists(dl.filePath)) {
      awaitingImport++;
      continue;
    }

    db.update(schema.downloads)
      .set({
        status: "wishlisted",
        wishlistRetries: 0,
        nextRetryAt: Date.now(),
        error: "Re-queued by playlist re-scan: file and Lexicon entry gone",
        completedAt: null,
        filePath: null,
      })
      .where(eq(schema.downloads.id, dl.id))
      .run();
    requeued++;
  }

  if (requeued > 0 || awaitingImport > 0) {
    log.info(`Reconciled playlist downloads`, { playlistId: playlistId ?? "all", requeued, awaitingImport });
  }

  return { requeued, awaitingImport };
}
