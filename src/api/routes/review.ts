import { Hono } from "hono";
import { existsSync, statSync, createReadStream } from "node:fs";
import { extname } from "node:path";
import { Readable } from "node:stream";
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

const AUDIO_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".aiff": "audio/aiff",
};

// GET /api/review/:id/audio — stream the candidate file of a pending review
// so it can be auditioned in the browser. The path comes from our own DB /
// the Lexicon API (never from the request), with Range support for seeking.
reviewRoutes.get("/:id/audio", async (c) => {
  const db = getDb();
  const match = db
    .select()
    .from(matches)
    .where(eq(matches.id, c.req.param("id")))
    .get();

  if (!match) return c.json({ error: "Match not found" }, 404);

  let filePath: string | null = null;
  if (match.targetType === "soulseek") {
    // Placed-file verification: path recorded in targetMeta
    try {
      filePath = (JSON.parse(match.targetMeta ?? "{}") as { filePath?: string }).filePath ?? null;
    } catch {
      filePath = null;
    }
  } else if (match.targetType === "lexicon") {
    const lexicon = new LexiconService(loadConfig().lexicon);
    const track = await lexicon.getTrack(String(match.targetId)).catch(() => null);
    filePath = track?.filePath ?? null;
  }

  const contentType = filePath ? AUDIO_TYPES[extname(filePath).toLowerCase()] : undefined;
  if (!filePath || !contentType || !existsSync(filePath)) {
    return c.json({ error: "Audio file not available" }, 404);
  }

  const size = statSync(filePath).size;
  const range = c.req.header("range");

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m?.[1] ? parseInt(m[1], 10) : 0;
    const end = m?.[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
    const stream = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes",
      },
    });
  }

  const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(size),
      "Accept-Ranges": "bytes",
    },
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

// GET /api/review/lexicon-search?q=... — search the live Lexicon library for
// manual assignment (bg45). Matches title OR artist substring, capped.
reviewRoutes.get("/lexicon-search", async (c) => {
  const q = (c.req.query("q") ?? "").trim();
  if (q.length < 2) return c.json({ tracks: [] });

  const lexicon = new LexiconService(loadConfig().lexicon);
  const all = await lexicon.getTracks();
  const needle = q.toLowerCase();
  const tracks = all
    .filter(
      (t) =>
        t.title.toLowerCase().includes(needle) ||
        t.artist.toLowerCase().includes(needle),
    )
    .slice(0, 25)
    .map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist,
      album: t.album ?? undefined,
      durationMs: t.durationMs ?? undefined,
    }));
  return c.json({ tracks });
});

// POST /api/review/:id/assign — manually link the source track to a chosen
// Lexicon track (bg45). Body: { lexiconTrackId, title, artist, album?, durationMs? }
reviewRoutes.post("/:id/assign", async (c) => {
  const body = await c.req.json<{
    lexiconTrackId?: string;
    title?: string;
    artist?: string;
    album?: string;
    durationMs?: number;
  }>();

  if (!body.lexiconTrackId || !body.title || !body.artist) {
    return c.json({ error: "lexiconTrackId, title and artist are required" }, 400);
  }

  const svc = getService();
  const result = await svc.manualAssign(c.req.param("id"), body.lexiconTrackId, {
    title: body.title,
    artist: body.artist,
    album: body.album,
    durationMs: body.durationMs,
  });
  return c.json({ ok: true, ...result });
});
