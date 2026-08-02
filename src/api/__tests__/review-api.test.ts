import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

let testDb: ReturnType<typeof drizzle<typeof schema>>;
let sqlite: InstanceType<typeof Database>;

vi.mock("../../db/client.js", () => ({
  getDb: () => testDb,
}));

vi.mock("../../config.js", () => ({
  loadConfig: () => ({
    spotify: { clientId: "", clientSecret: "", redirectUri: "" },
    lexicon: { url: "http://localhost:48624", downloadRoot: "/tmp" },
    soulseek: { slskdUrl: "http://localhost:5030", slskdApiKey: "test", searchDelayMs: 0, downloadDir: "/tmp" },
    matching: { autoAcceptThreshold: 0.9, reviewThreshold: 0.7 },
    download: { formats: ["flac", "mp3"], minBitrate: 320, concurrency: 2 },
    jobRunner: { pollIntervalMs: 1000, wishlistIntervalMs: 21600000 },
  }),
  saveConfig: vi.fn(),
}));

// Mock services used by other routes
vi.mock("../../services/playlist-service.js", () => ({
  PlaylistService: vi.fn().mockImplementation(() => ({
    getPlaylist: vi.fn().mockReturnValue(null),
    getPlaylists: vi.fn().mockReturnValue([]),
  })),
}));

const mockLexiconGetTracks = vi.fn().mockResolvedValue([]);
const mockLexiconGetTrack = vi.fn().mockResolvedValue(null);
vi.mock("../../services/lexicon-service.js", () => ({
  LexiconService: vi.fn().mockImplementation(function () {
    return {
      getTracks: mockLexiconGetTracks,
      getTrack: mockLexiconGetTrack,
      getPlaylistByName: vi.fn().mockResolvedValue(null),
      ping: vi.fn().mockResolvedValue(true),
    };
  }),
}));

vi.mock("../../services/download-service.js", () => ({
  DownloadService: vi.fn().mockImplementation(() => ({
    cleanupEmptyDirs: vi.fn().mockReturnValue(0),
    deleteDownloadFile: vi.fn().mockReturnValue(false),
  })),
}));

vi.mock("../../utils/health.js", () => ({
  checkHealth: vi.fn().mockResolvedValue({
    spotify: { ok: true },
    lexicon: { ok: true },
    soulseek: { ok: true },
  }),
}));

vi.mock("../../services/spotify-service.js", () => ({
  SpotifyService: vi.fn().mockImplementation(() => ({
    isAuthenticated: vi.fn().mockResolvedValue(false),
  })),
}));

vi.mock("../../services/soulseek-service.js", () => ({
  SoulseekService: vi.fn().mockImplementation(() => ({
    ping: vi.fn().mockResolvedValue(true),
  })),
}));

import { createApp } from "../server.js";
import { resetLiveLexiconIdsCache } from "../routes/review.js";

function freshDb() {
  sqlite = new Database(":memory:");
  sqlite.pragma("journal_mode = WAL");
  testDb = drizzle(sqlite, { schema });
  migrate(testDb, { migrationsFolder });
}

function insertTrack(overrides?: Partial<schema.NewTrack>) {
  const id = crypto.randomUUID();
  return testDb.insert(schema.tracks).values({
    id,
    spotifyId: `sp-${id.slice(0, 8)}`,
    title: "Test Track",
    artist: "Test Artist",
    durationMs: 240000,
    ...overrides,
  }).returning().get();
}

function insertPlaylist(overrides?: Partial<schema.NewPlaylist>) {
  const id = crypto.randomUUID();
  return testDb.insert(schema.playlists).values({
    id,
    name: "Test Playlist",
    ...overrides,
  }).returning().get();
}

function insertPlaylistTrack(playlistId: string, trackId: string) {
  return testDb.insert(schema.playlistTracks).values({
    id: crypto.randomUUID(),
    playlistId,
    trackId,
    position: 0,
  }).returning().get();
}

function insertMatch(overrides?: Partial<schema.NewMatch>) {
  const id = crypto.randomUUID();
  return testDb.insert(schema.matches).values({
    id,
    sourceType: "spotify",
    sourceId: crypto.randomUUID(),
    targetType: "lexicon",
    targetId: crypto.randomUUID(),
    score: 0.75,
    confidence: "review",
    method: "fuzzy",
    status: "pending",
    targetMeta: JSON.stringify({ title: "Lexicon Track", artist: "Lexicon Artist" }),
    parkedAt: Date.now(),
    ...overrides,
  }).returning().get();
}

describe("Review API", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    resetLiveLexiconIdsCache();
    freshDb();
    app = createApp();
  });

  afterEach(() => {
    sqlite.close();
  });

  async function get(path: string) {
    const res = await app.request(path);
    return { status: res.status, body: await res.json() };
  }

  async function post(path: string, body?: unknown) {
    const res = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  }

  describe("GET /api/review", () => {
    it("returns empty list when no pending reviews", async () => {
      const { status, body } = await get("/api/review");
      expect(status).toBe(200);
      expect(body).toEqual([]);
    });

    it("returns pending reviews with enriched data", async () => {
      const track = insertTrack({ title: "My Song", artist: "My Artist" });
      const playlist = insertPlaylist({ name: "Chill Vibes" });
      insertPlaylistTrack(playlist.id, track.id);

      // Target must exist in the (mocked) live Lexicon library or the
      // dead-target filter hides it
      mockLexiconGetTracks.mockResolvedValue([
        { id: "42", title: "Lex Song", artist: "Lex Artist", filePath: "/x/42.mp3" },
      ]);
      insertMatch({
        sourceId: track.id,
        status: "pending",
        score: 0.8,
        confidence: "review",
        targetId: "42",
        targetMeta: JSON.stringify({ title: "Lex Song", artist: "Lex Artist" }),
      });

      const { status, body } = await get("/api/review");
      expect(status).toBe(200);
      expect(body).toHaveLength(1);
      expect(body[0].spotifyTrack.title).toBe("My Song");
      expect(body[0].lexiconTrack.title).toBe("Lex Song");
      expect(body[0].playlistName).toBe("Chill Vibes");
      expect(body[0].score).toBe(0.8);
    });

    it("does not return confirmed or rejected matches", async () => {
      const track = insertTrack();
      insertMatch({ sourceId: track.id, status: "confirmed" });
      insertMatch({ sourceId: track.id, status: "rejected" });

      const { body } = await get("/api/review");
      expect(body).toEqual([]);
    });
  });

  describe("dead-target filtering (awaiting re-match)", () => {
    function lexTrack(id: string) {
      return { id, title: "T", artist: "A", filePath: `/x/${id}.mp3` };
    }

    it("hides pending matches whose Lexicon target no longer exists", async () => {
      mockLexiconGetTracks.mockResolvedValue([lexTrack("100")]);
      const t1 = insertTrack({ title: "Visible" });
      const t2 = insertTrack({ title: "Hidden" });
      insertMatch({ sourceId: t1.id, targetId: "100" }); // live
      insertMatch({ sourceId: t2.id, targetId: "999" }); // dead

      const { body } = await get("/api/review");
      expect(body).toHaveLength(1);
      expect(body[0].spotifyTrack.title).toBe("Visible");

      resetLiveLexiconIdsCache();
      const { body: stats } = await get("/api/review/stats");
      expect(stats.pending).toBe(1);
      expect(stats.awaitingRematch).toBe(1);
    });

    it("keeps soulseek (placed-file) reviews regardless of Lexicon ids", async () => {
      mockLexiconGetTracks.mockResolvedValue([lexTrack("100")]);
      const t = insertTrack({ title: "Placed" });
      insertMatch({
        sourceId: t.id,
        targetType: "soulseek",
        targetId: "user:file.flac",
        method: "placed",
      });

      const { body } = await get("/api/review");
      expect(body).toHaveLength(1);
      expect(body[0].spotifyTrack.title).toBe("Placed");
    });

    it("degrades to unfiltered when Lexicon is unreachable", async () => {
      mockLexiconGetTracks.mockRejectedValue(new Error("lexicon down"));
      const t = insertTrack({ title: "Unfiltered" });
      insertMatch({ sourceId: t.id, targetId: "999" }); // would be dead

      const { body } = await get("/api/review");
      expect(body).toHaveLength(1);

      resetLiveLexiconIdsCache();
      const { body: stats } = await get("/api/review/stats");
      expect(stats.awaitingRematch).toBe(0);
    });
  });

  describe("GET /api/review/:id/audio", () => {
    it("streams a placed file recorded in targetMeta", async () => {
      const { writeFileSync, mkdtempSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { tmpdir } = await import("node:os");
      const dir = mkdtempSync(join(tmpdir(), "review-audio-"));
      const filePath = join(dir, "candidate.mp3");
      writeFileSync(filePath, Buffer.from("ID3-fake-audio-bytes"));

      const track = insertTrack();
      const match = insertMatch({
        sourceId: track.id,
        targetType: "soulseek",
        targetId: "u:f",
        method: "placed",
        targetMeta: JSON.stringify({ title: "X", artist: "Y", filePath }),
      });

      const res = await app.request(`/api/review/${match.id}/audio`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("audio/mpeg");
      const body = await res.arrayBuffer();
      expect(Buffer.from(body).toString()).toContain("ID3-fake-audio-bytes");
    });

    it("supports Range requests for seeking", async () => {
      const { writeFileSync, mkdtempSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { tmpdir } = await import("node:os");
      const dir = mkdtempSync(join(tmpdir(), "review-audio-"));
      const filePath = join(dir, "candidate.flac");
      writeFileSync(filePath, Buffer.from("0123456789"));

      const track = insertTrack();
      const match = insertMatch({
        sourceId: track.id,
        targetType: "soulseek",
        targetId: "u:f",
        method: "placed",
        targetMeta: JSON.stringify({ title: "X", artist: "Y", filePath }),
      });

      const res = await app.request(`/api/review/${match.id}/audio`, {
        headers: { range: "bytes=2-5" },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("2345");
    });

    it("resolves lexicon targets via the Lexicon API", async () => {
      const { writeFileSync, mkdtempSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { tmpdir } = await import("node:os");
      const dir = mkdtempSync(join(tmpdir(), "review-audio-"));
      const filePath = join(dir, "lex.mp3");
      writeFileSync(filePath, Buffer.from("lex-bytes"));
      mockLexiconGetTrack.mockResolvedValueOnce({ id: "77", title: "T", artist: "A", filePath });

      const track = insertTrack();
      const match = insertMatch({ sourceId: track.id, targetId: "77" });

      const res = await app.request(`/api/review/${match.id}/audio`);
      expect(res.status).toBe(200);
      expect(mockLexiconGetTrack).toHaveBeenCalledWith("77");
    });

    it("404s when the file is missing or match unknown", async () => {
      const track = insertTrack();
      const match = insertMatch({
        sourceId: track.id,
        targetType: "soulseek",
        targetId: "u:f",
        targetMeta: JSON.stringify({ title: "X", artist: "Y", filePath: "/gone/x.mp3" }),
      });

      expect((await app.request(`/api/review/${match.id}/audio`)).status).toBe(404);
      expect((await app.request(`/api/review/nonexistent/audio`)).status).toBe(404);
    });
  });

  describe("GET /api/review/stats", () => {
    it("returns zeroes when no matches", async () => {
      const { status, body } = await get("/api/review/stats");
      expect(status).toBe(200);
      expect(body.pending).toBe(0);
      expect(body.confirmed).toBe(0);
      expect(body.rejected).toBe(0);
    });

    it("returns counts by status", async () => {
      insertMatch({ status: "pending" });
      insertMatch({ status: "pending" });
      insertMatch({ status: "confirmed" });
      insertMatch({ status: "rejected" });

      const { body } = await get("/api/review/stats");
      expect(body.pending).toBe(2);
      expect(body.confirmed).toBe(1);
      expect(body.rejected).toBe(1);
    });
  });

  describe("POST /api/review/:id/confirm", () => {
    it("confirms a pending match", async () => {
      const match = insertMatch({ status: "pending" });

      const { status, body } = await post(`/api/review/${match.id}/confirm`);
      expect(status).toBe(200);
      expect(body.ok).toBe(true);

      const updated = testDb.select().from(schema.matches).where(eq(schema.matches.id, match.id)).get();
      expect(updated!.status).toBe("confirmed");
    });

    it("returns 500 for non-existent match", async () => {
      const { status } = await post("/api/review/nonexistent/confirm");
      expect(status).toBe(500);
    });
  });

  describe("POST /api/review/:id/reject", () => {
    it("rejects a pending match and queues a search job", async () => {
      const track = insertTrack();
      const playlist = insertPlaylist();
      insertPlaylistTrack(playlist.id, track.id);
      const match = insertMatch({ sourceId: track.id, status: "pending" });

      const { status, body } = await post(`/api/review/${match.id}/reject`);
      expect(status).toBe(200);
      expect(body.ok).toBe(true);

      const updated = testDb.select().from(schema.matches).where(eq(schema.matches.id, match.id)).get();
      expect(updated!.status).toBe("rejected");

      // A search job should be auto-queued (bg66) — release to normal download search
      const jobs = testDb.select().from(schema.jobs).where(eq(schema.jobs.type, "search")).all();
      expect(jobs).toHaveLength(1);
      expect(JSON.parse(jobs[0].payload!).trackId).toBe(track.id);
    });

    it("returns 500 for non-existent match", async () => {
      const { status } = await post("/api/review/nonexistent/reject");
      expect(status).toBe(500);
    });
  });

  describe("GET /api/review/lexicon-search", () => {
    it("returns matches on title or artist substring", async () => {
      mockLexiconGetTracks.mockResolvedValue([
        { id: "1", title: "Golden Era", artist: "David Morales", filePath: "/a.mp3" },
        { id: "2", title: "Something Else", artist: "Roisin Murphy", filePath: "/b.mp3" },
        { id: "3", title: "Nope", artist: "Nobody", filePath: "/c.mp3" },
      ]);

      const { status, body } = await get("/api/review/lexicon-search?q=golden");
      expect(status).toBe(200);
      expect(body.tracks.map((t: { id: string }) => t.id)).toEqual(["1"]);

      const byArtist = await get("/api/review/lexicon-search?q=murphy");
      expect(byArtist.body.tracks.map((t: { id: string }) => t.id)).toEqual(["2"]);
    });

    it("returns empty for queries shorter than 2 chars", async () => {
      const { body } = await get("/api/review/lexicon-search?q=a");
      expect(body.tracks).toEqual([]);
    });
  });

  describe("POST /api/review/:id/assign", () => {
    it("links the source track to a chosen Lexicon track and ends downloads", async () => {
      const track = insertTrack();
      const match = insertMatch({ sourceId: track.id, targetId: "lex-nearmiss", status: "pending" });
      testDb
        .insert(schema.downloads)
        .values({ id: crypto.randomUUID(), trackId: track.id, status: "wishlisted", origin: "not_found", createdAt: Date.now() })
        .run();

      const { status, body } = await post(`/api/review/${match.id}/assign`, {
        lexiconTrackId: "lex-correct",
        title: "Correct Version",
        artist: "Artist",
        durationMs: 300_000,
      });

      expect(status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.downloadsCleaned).toBe(1);

      const confirmed = testDb
        .select()
        .from(schema.matches)
        .where(eq(schema.matches.targetId, "lex-correct"))
        .get();
      expect(confirmed!.status).toBe("confirmed");
      expect(confirmed!.method).toBe("manual");
      expect(testDb.select().from(schema.downloads).where(eq(schema.downloads.trackId, track.id)).all()).toHaveLength(0);
    });

    it("returns 400 when required fields are missing", async () => {
      const match = insertMatch({ status: "pending" });
      const { status } = await post(`/api/review/${match.id}/assign`, { lexiconTrackId: "x" });
      expect(status).toBe(400);
    });
  });

  describe("POST /api/review/bulk", () => {
    it("bulk confirms multiple matches", async () => {
      const m1 = insertMatch({ status: "pending" });
      const m2 = insertMatch({ status: "pending" });

      const { status, body } = await post("/api/review/bulk", {
        matchIds: [m1.id, m2.id],
        action: "confirm",
      });

      expect(status).toBe(200);
      expect(body.confirmed).toBe(2);
    });

    it("bulk rejects multiple matches", async () => {
      const t1 = insertTrack();
      const t2 = insertTrack();
      const playlist = insertPlaylist();
      insertPlaylistTrack(playlist.id, t1.id);
      insertPlaylistTrack(playlist.id, t2.id);
      const m1 = insertMatch({ sourceId: t1.id, status: "pending" });
      const m2 = insertMatch({ sourceId: t2.id, status: "pending" });

      const { status, body } = await post("/api/review/bulk", {
        matchIds: [m1.id, m2.id],
        action: "reject",
      });

      expect(status).toBe(200);
      expect(body.rejected).toBe(2);
      expect(body.downloadsQueued).toBe(2);
    });

    it("returns 400 when matchIds is missing", async () => {
      const { status, body } = await post("/api/review/bulk", { action: "confirm" });
      expect(status).toBe(400);
      expect(body.error).toBeDefined();
    });

    it("returns 400 when action is invalid", async () => {
      const { status, body } = await post("/api/review/bulk", {
        matchIds: ["abc"],
        action: "invalid",
      });
      expect(status).toBe(400);
      expect(body.error).toBeDefined();
    });
  });
});
