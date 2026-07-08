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
