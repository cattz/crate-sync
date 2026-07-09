import { Hono } from "hono";
import { eq, and } from "drizzle-orm";
import { loadConfig } from "../../config.js";
import { getDb } from "../../db/client.js";
import { matches } from "../../db/schema.js";
import { ReviewService } from "../../services/review-service.js";
import { LexiconService } from "../../services/lexicon-service.js";

export const reviewRoutes = new Hono();

function getService() {
  const config = loadConfig();
  return ReviewService.fromDb(config);
}

// Live Lexicon track ids, cached briefly. Pending matches whose target no
// longer exists are NOT reviewable — confirming re-links a dead id and
// rejecting queues a possibly-pointless download — so the review endpoints
// hide them ("awaiting re-match") instead of presenting them as decisions.
let liveIdsCache: { ids: Set<string>; at: number } | null = null;
const LIVE_IDS_TTL_MS = 60_000;

/** Test hook. */
export function resetLiveLexiconIdsCache(): void {
  liveIdsCache = null;
}

async function getLiveLexiconIds(): Promise<Set<string> | null> {
  if (liveIdsCache && Date.now() - liveIdsCache.at < LIVE_IDS_TTL_MS) {
    return liveIdsCache.ids;
  }
  try {
    const lexicon = new LexiconService(loadConfig().lexicon);
    const ids = new Set((await lexicon.getTracks()).map((t) => String(t.id)));
    liveIdsCache = { ids, at: Date.now() };
    return ids;
  } catch {
    // Lexicon unreachable: degrade to unfiltered rather than an empty queue
    return liveIdsCache?.ids ?? null;
  }
}

// GET /api/review — list pending reviews, optional ?playlistId= filter.
// Dead-target lexicon matches are excluded (see awaitingRematch in /stats).
reviewRoutes.get("/", async (c) => {
  const svc = getService();
  const playlistId = c.req.query("playlistId");
  const pending = await svc.getPending(playlistId || undefined);

  const live = await getLiveLexiconIds();
  const visible = live
    ? pending.filter((p) => p.targetType !== "lexicon" || live.has(String(p.targetId)))
    : pending;

  return c.json(visible);
});

// GET /api/review/stats — review statistics.
// pending excludes dead-target matches; they are reported as awaitingRematch.
reviewRoutes.get("/stats", async (c) => {
  const svc = getService();
  const stats = await svc.getStats();

  let awaitingRematch = 0;
  const live = await getLiveLexiconIds();
  if (live) {
    const rows = getDb()
      .select({ targetId: matches.targetId })
      .from(matches)
      .where(
        and(
          eq(matches.sourceType, "spotify"),
          eq(matches.targetType, "lexicon"),
          eq(matches.status, "pending"),
        ),
      )
      .all();
    awaitingRematch = rows.filter((r) => !live.has(String(r.targetId))).length;
  }

  return c.json({
    ...stats,
    pending: Math.max(0, stats.pending - awaitingRematch),
    awaitingRematch,
  });
});

// POST /api/review/bulk — bulk confirm or reject
reviewRoutes.post("/bulk", async (c) => {
  const svc = getService();
  const body = await c.req.json<{ matchIds: string[]; action: "confirm" | "reject" }>();

  if (!body.matchIds || !Array.isArray(body.matchIds) || body.matchIds.length === 0) {
    return c.json({ error: "matchIds array is required" }, 400);
  }

  if (!["confirm", "reject"].includes(body.action)) {
    return c.json({ error: "action must be 'confirm' or 'reject'" }, 400);
  }

  if (body.action === "confirm") {
    const result = await svc.bulkConfirm(body.matchIds);
    return c.json(result);
  } else {
    const result = await svc.bulkReject(body.matchIds);
    return c.json(result);
  }
});

// POST /api/review/:id/confirm — confirm a match
reviewRoutes.post("/:id/confirm", async (c) => {
  const svc = getService();
  await svc.confirm(c.req.param("id"));
  return c.json({ ok: true });
});

// POST /api/review/:id/reject — reject a match (auto-queues download)
reviewRoutes.post("/:id/reject", async (c) => {
  const svc = getService();
  await svc.reject(c.req.param("id"));
  return c.json({ ok: true });
});
