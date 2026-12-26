import { Hono } from "hono";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "../../db/client.js";
import { downloads, tracks, playlists } from "../../db/schema.js";
import { eq, desc, inArray, and, like } from "drizzle-orm";
import { loadConfig } from "../../config.js";
import { DownloadService } from "../../services/download-service.js";
import { parseSourceMeta } from "../../sources/registry.js";
import { createJob } from "../../jobs/runner.js";
import { LexiconService } from "../../services/lexicon-service.js";
import { latestHeldReport, releaseHeldRequeues } from "../../services/match-health.js";

export const downloadRoutes = new Hono();

// GET /api/downloads/recent — last 50 completed downloads with track + playlist info
downloadRoutes.get("/recent", (c) => {
  const db = getDb();

  const rows = db
    .select({
      id: downloads.id,
      trackTitle: tracks.title,
      trackArtist: tracks.artist,
      playlistName: playlists.name,
      filePath: downloads.filePath,
      completedAt: downloads.completedAt,
    })
    .from(downloads)
    .innerJoin(tracks, eq(downloads.trackId, tracks.id))
    .leftJoin(playlists, eq(downloads.playlistId, playlists.id))
    .where(eq(downloads.status, "done"))
    .orderBy(desc(downloads.completedAt))
    .limit(50)
    .all();

  return c.json(rows);
});

// GET /api/downloads?status=pending&playlistId=xxx
downloadRoutes.get("/", (c) => {
  const db = getDb();
  const status = c.req.query("status");
  const playlistId = c.req.query("playlistId");

  let query = db.select().from(downloads).$dynamic();

  if (status) {
    query = query.where(
      eq(downloads.status, status as "pending" | "searching" | "downloading" | "validating" | "moving" | "done" | "failed"),
    );
  }

  if (playlistId) {
    query = query.where(eq(downloads.playlistId, playlistId));
  }

  const results = query.orderBy(desc(downloads.createdAt)).all();

  // Enrich with track info + legacy slskd fields derived from source_meta
  // (the web matches SignalR transfer progress by username/filename)
  const enriched = results.map((d) => {
    const track = db.select().from(tracks).where(eq(tracks.id, d.trackId)).get();
    const meta = parseSourceMeta(d);
    return {
      ...d,
      slskdUsername: (meta.username as string | undefined) ?? null,
      slskdFilename: (meta.filename as string | undefined) ?? null,
      soulseekPath: (meta.filename as string | undefined) ?? null,
      track,
    };
  });

  return c.json(enriched);
});

// DELETE /api/downloads?status=done|failed
downloadRoutes.delete("/", (c) => {
  const db = getDb();
  const status = c.req.query("status");

  const allowed = ["done", "failed"] as const;
  if (!status || !allowed.includes(status as (typeof allowed)[number])) {
    return c.json({ error: "Query param ?status must be 'done' or 'failed'" }, 400);
  }

  const ids = db
    .select({ id: downloads.id })
    .from(downloads)
    .where(eq(downloads.status, status as "done" | "failed"))
    .all()
    .map((r) => r.id);

  if (ids.length > 0) {
    db.delete(downloads).where(inArray(downloads.id, ids)).run();
  }

  return c.json({ deleted: ids.length });
});

// POST /api/downloads/clean-empty-dirs — remove empty subdirectories from slskd downloads
// (must be registered before /:id to avoid matching "clean-empty-dirs" as an id)
downloadRoutes.post("/clean-empty-dirs", (c) => {
  const db = getDb();
  const config = loadConfig();

  const svc = DownloadService.fromDb(
    db,
    config.soulseek,
    config.download,
    config.lexicon,
    config.matching,
  );
  const removed = svc.cleanupEmptyDirs();

  return c.json({ removed });
});

// POST /api/downloads/rescue — trigger an orphan rescue scan
// (must be registered before /:id to avoid matching "rescue" as an id)
downloadRoutes.post("/rescue", (c) => {
  const job = createJob({
    type: "orphan_rescue",
    status: "queued",
    priority: 2,
  });

  return c.json({ ok: true, jobId: job.id });
});

// POST /api/downloads/verify — re-verify placed downloads against their
// tracks (bg57). Body: { playlistId?, scope?: "unverified"|"suspect"|"all" }.
// Writes verdicts and routes failures/suspects to review; never touches files.
downloadRoutes.post("/verify", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const scope = ["unverified", "suspect", "all"].includes(body.scope)
    ? body.scope
    : "unverified";

  const job = createJob({
    type: "library_verify",
    status: "queued",
    priority: 2,
    payload: JSON.stringify({
      playlistId: typeof body.playlistId === "string" ? body.playlistId : undefined,
      scope,
    }),
  });

  return c.json({ ok: true, jobId: job.id, scope });
});

// Marker written by the wishlist runner when a track exhausts its retries.
const GAVE_UP_PREFIX = "Gave up after";

// GET /api/downloads/shelved — tracks that exhausted their wishlist retries
// (bg45 shelve-lite): surfaced distinctly from real failures so they can be
// reviewed and bulk-retried without wading through the failed pile.
downloadRoutes.get("/shelved", (c) => {
  const db = getDb();
  const rows = db
    .select({
      id: downloads.id,
      trackTitle: tracks.title,
      trackArtist: tracks.artist,
      playlistName: playlists.name,
      wishlistRetries: downloads.wishlistRetries,
      error: downloads.error,
      completedAt: downloads.completedAt,
    })
    .from(downloads)
    .innerJoin(tracks, eq(downloads.trackId, tracks.id))
    .leftJoin(playlists, eq(downloads.playlistId, playlists.id))
    .where(and(eq(downloads.status, "failed"), like(downloads.error, `${GAVE_UP_PREFIX}%`)))
    .orderBy(desc(downloads.completedAt))
    .all();

  return c.json(rows);
});

// POST /api/downloads/retry-shelved — re-open selected shelved tracks with a
// fresh retry budget and queue a search for each. Body: { ids: string[] }.
downloadRoutes.post("/retry-shelved", async (c) => {
  const db = getDb();
  const body = await c.req.json<{ ids?: string[] }>().catch(() => ({ ids: [] as string[] }));
  const rawIds = (body as { ids?: string[] }).ids;
  const ids = Array.isArray(rawIds) ? rawIds.filter((x): x is string => typeof x === "string") : [];
  if (ids.length === 0) {
    return c.json({ error: "ids array is required" }, 400);
  }

  const rows = db
    .select()
    .from(downloads)
    .where(
      and(
        inArray(downloads.id, ids),
        eq(downloads.status, "failed"),
        like(downloads.error, `${GAVE_UP_PREFIX}%`),
      ),
    )
    .all();

  let requeued = 0;
  for (const dl of rows) {
    const track = db.select().from(tracks).where(eq(tracks.id, dl.trackId)).get();
    if (!track) continue;

    // Fresh retry budget, due immediately; the download/search handlers absorb
    // this wishlisted row on success (same contract as the single retry).
    db.update(downloads)
      .set({ status: "wishlisted", wishlistRetries: 0, nextRetryAt: Date.now(), error: null, completedAt: null })
      .where(eq(downloads.id, dl.id))
      .run();

    createJob({
      type: "search",
      status: "queued",
      priority: 2,
      payload: JSON.stringify({
        trackId: track.id,
        downloadId: dl.id,
        playlistId: dl.playlistId,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
        queryIndex: 0,
      }),
    });
    requeued++;
  }

  return c.json({ ok: true, requeued });
});

// GET /api/downloads/held — lost downloads the last reconcile sweep held
// instead of re-queueing (bg91), per playlist
downloadRoutes.get("/held", (c) => {
  return c.json(latestHeldReport(getDb()) ?? { checkedAt: null, held: [], needsReview: 0 });
});

// POST /api/downloads/held/release — re-queue the held downloads of the
// selected playlists. Body: { playlists: [{ playlistId: string | null, count }] },
// where count is the number shown to the user.
downloadRoutes.post("/held/release", async (c) => {
  const body = await c.req.json<{ playlists?: unknown }>().catch(() => ({ playlists: undefined }));
  const selection = body?.playlists;
  const valid = (x: unknown): x is { playlistId: string | null; count: number } => {
    const s = x as { playlistId?: unknown; count?: unknown } | null;
    return s != null && (s.playlistId === null || typeof s.playlistId === "string") && Number.isInteger(s.count);
  };
  if (!Array.isArray(selection) || selection.length === 0 || !selection.every(valid)) {
    return c.json({ error: "playlists array of { playlistId, count } is required" }, 400);
  }

  const config = loadConfig();
  let lexiconTracks;
  try {
    lexiconTracks = await new LexiconService(config.lexicon).getTracks();
  } catch (err) {
    return c.json({ error: `Lexicon unreachable: ${err instanceof Error ? err.message : String(err)}` }, 502);
  }

  const result = releaseHeldRequeues(getDb(), selection, new Set(lexiconTracks.map((t) => String(t.id))), {
    downloadRoot: config.lexicon.downloadRoot,
    lexiconTracks,
  });
  if (result.rootUnavailable) {
    return c.json({ error: `Download folder unavailable: ${config.lexicon.downloadRoot}` }, 409);
  }

  // Starts the searches and refreshes the held list
  createJob({ type: "wishlist_run", status: "queued", priority: 3 });
  return c.json({ ok: true, requeued: result.requeued, changed: result.changed });
});

// GET /api/downloads/wishlist — wishlisted downloads with track + playlist info
downloadRoutes.get("/wishlist", (c) => {
  const db = getDb();

  const rows = db
    .select({
      id: downloads.id,
      trackTitle: tracks.title,
      trackArtist: tracks.artist,
      playlistName: playlists.name,
      wishlistRetries: downloads.wishlistRetries,
      nextRetryAt: downloads.nextRetryAt,
      error: downloads.error,
      createdAt: downloads.createdAt,
    })
    .from(downloads)
    .innerJoin(tracks, eq(downloads.trackId, tracks.id))
    .leftJoin(playlists, eq(downloads.playlistId, playlists.id))
    .where(eq(downloads.status, "wishlisted"))
    .orderBy(desc(downloads.createdAt))
    .all();

  return c.json(rows);
});

// DELETE /api/downloads/:id — delete a single wishlisted/failed download record
downloadRoutes.delete("/:id", (c) => {
  const db = getDb();
  const id = c.req.param("id");
  const download = db.select().from(downloads).where(eq(downloads.id, id)).get();

  if (!download) {
    return c.json({ error: "Download not found" }, 404);
  }

  const allowed = ["wishlisted", "failed"] as const;
  if (!allowed.includes(download.status as (typeof allowed)[number])) {
    return c.json({ error: "Can only delete wishlisted or failed downloads" }, 400);
  }

  db.delete(downloads).where(eq(downloads.id, id)).run();
  return c.json({ ok: true });
});

// POST /api/downloads/:id/retry — force-retry a wishlisted track
downloadRoutes.post("/:id/retry", (c) => {
  const db = getDb();
  const id = c.req.param("id");
  const download = db.select().from(downloads).where(eq(downloads.id, id)).get();

  if (!download) {
    return c.json({ error: "Download not found" }, 404);
  }

  if (download.status !== "wishlisted") {
    return c.json({ error: "Can only retry wishlisted downloads" }, 400);
  }

  const track = db.select().from(tracks).where(eq(tracks.id, download.trackId)).get();
  if (!track) {
    return c.json({ error: "Track not found" }, 404);
  }

  // Keep the row wishlisted — a "pending" status is a dead end no pipeline
  // path ever updates (it used to strand orphan rows). The download handler
  // absorbs this row if the search succeeds; the search handler increments
  // it if the search fails. Push nextRetryAt out so the hourly wishlist run
  // doesn't double-fire a search while this manual one is in flight.
  db.update(downloads)
    .set({ error: null, nextRetryAt: Date.now() + 3600_000 })
    .where(eq(downloads.id, id))
    .run();

  // Create a search job for this track
  const job = createJob({
    type: "search",
    status: "queued",
    priority: 2,
    payload: JSON.stringify({
      trackId: track.id,
      downloadId: download.id,
      playlistId: download.playlistId,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: track.durationMs,
      queryIndex: 0,
    }),
  });

  return c.json({ ok: true, jobId: job.id });
});

// GET /api/downloads/:id
downloadRoutes.get("/:id", (c) => {
  const db = getDb();
  const download = db.select().from(downloads).where(eq(downloads.id, c.req.param("id"))).get();

  if (!download) {
    return c.json({ error: "Download not found" }, 404);
  }

  const track = db.select().from(tracks).where(eq(tracks.id, download.trackId)).get();
  return c.json({ ...download, track });
});

// DELETE /api/downloads/:id/file — delete the physical file for a download
downloadRoutes.delete("/:id/file", (c) => {
  const db = getDb();
  const config = loadConfig();
  const download = db.select().from(downloads).where(eq(downloads.id, c.req.param("id"))).get();

  if (!download) {
    return c.json({ error: "Download not found" }, 404);
  }

  // Try to find the file: check the source's remote filename first, then filePath
  const metaFilename = parseSourceMeta(download).filename;
  const filePath = (typeof metaFilename === "string" ? metaFilename : null) ?? download.filePath;
  if (!filePath) {
    return c.json({ deleted: false, reason: "No file path recorded" });
  }

  // Also check inside slskd download dir if path is relative
  const resolvedPath = filePath.startsWith("/")
    ? filePath
    : join(config.soulseek.downloadDir, filePath);

  if (!existsSync(resolvedPath)) {
    return c.json({ deleted: false, reason: "File not found on disk" });
  }

  const svc = DownloadService.fromDb(
    db,
    config.soulseek,
    config.download,
    config.lexicon,
    config.matching,
  );
  const deleted = svc.deleteDownloadFile(resolvedPath);

  if (deleted) {
    // Clear the file path from the download record
    db.update(downloads)
      .set({ filePath: null })
      .where(eq(downloads.id, download.id))
      .run();
  }

  return c.json({ deleted });
});
