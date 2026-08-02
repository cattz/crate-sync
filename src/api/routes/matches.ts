import { Hono } from "hono";
import { getDb } from "../../db/client.js";
import { matches, tracks } from "../../db/schema.js";
import { eq } from "drizzle-orm";
import { loadConfig } from "../../config.js";
import { LexiconService } from "../../services/lexicon-service.js";
import { ReviewService } from "../../services/review-service.js";
import { revalidateLexiconMatches, cleanupSupersededPendingMatches } from "../../services/match-health.js";

export const matchRoutes = new Hono();

// POST /api/matches/revalidate — flip confirmed lexicon matches whose target
// no longer exists back to pending (stale matches empty playlists, break
// tagging, and wrongly block downloads), then re-score every pending Lexicon
// match against the CURRENT matcher (bg63) so a matcher/threshold change
// (like the artist-reject gate) retroactively cleans up near-misses that
// no longer qualify instead of leaving them stranded in Review forever.
matchRoutes.post("/revalidate", async (c) => {
  const db = getDb();
  const config = loadConfig();
  const lexicon = new LexiconService(config.lexicon);
  const liveTracks = await lexicon.getTracks();
  const liveIds = new Set(liveTracks.map((t) => String(t.id)));
  const result = revalidateLexiconMatches(db, liveIds);
  const cleanup = cleanupSupersededPendingMatches(db, liveIds);

  const liveById = new Map(liveTracks.map((t) => [String(t.id), t]));
  const reviewService = ReviewService.fromDb(config, db);
  const rescore = await reviewService.rescorePendingLexiconMatches(liveById);

  return c.json({
    ok: true,
    ...result,
    ...cleanup,
    rescored: rescore.checked,
    rescoreRejected: rescore.rejected,
    liveLexiconTracks: liveIds.size,
  });
});

// GET /api/matches?status=pending&playlistId=xxx
matchRoutes.get("/", async (c) => {
  const db = getDb();
  const status = c.req.query("status");

  let query = db.select().from(matches).$dynamic();

  if (status) {
    query = query.where(eq(matches.status, status as "pending" | "confirmed" | "rejected"));
  }

  const results = query.all();

  // Fetch Lexicon tracks once for target enrichment
  const lexiconTargetIds = new Set(
    results.filter((m) => m.targetType === "lexicon").map((m) => m.targetId),
  );

  let lexiconById = new Map<string, { id: string; title: string; artist: string; album?: string; durationMs?: number; filePath: string }>();

  if (lexiconTargetIds.size > 0) {
    try {
      const config = loadConfig();
      const lexicon = new LexiconService(config.lexicon);
      const allTracks = await lexicon.getTracks();
      for (const lt of allTracks) {
        if (lexiconTargetIds.has(lt.id)) {
          lexiconById.set(lt.id, lt);
        }
      }
    } catch {
      // Lexicon unavailable — enrich without target track info
    }
  }

  // Enrich with source track info and target track info
  const enriched = results.map((m) => {
    const sourceTrack =
      m.sourceType === "spotify"
        ? db.select().from(tracks).where(eq(tracks.id, m.sourceId)).get()
        : null;

    const targetTrack = lexiconById.get(m.targetId) ?? null;

    return { ...m, sourceTrack, targetTrack };
  });

  return c.json(enriched);
});

// PUT /api/matches/:id  { status: "confirmed" | "rejected" }
matchRoutes.put("/:id", async (c) => {
  const body = await c.req.json<{ status: string }>();

  if (!["confirmed", "rejected"].includes(body.status)) {
    return c.json({ error: "Status must be 'confirmed' or 'rejected'" }, 400);
  }

  const config = loadConfig();
  const reviewService = ReviewService.fromDb(config);

  if (body.status === "confirmed") {
    await reviewService.confirm(c.req.param("id"));
  } else {
    await reviewService.reject(c.req.param("id"));
  }

  const db = getDb();
  const updated = db.select().from(matches).where(eq(matches.id, c.req.param("id"))).get();
  return c.json(updated);
});
