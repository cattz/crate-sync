import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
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

function insertMatch(overrides?: Partial<schema.NewMatch>) {
  const id = crypto.randomUUID();
  return testDb.insert(schema.matches).values({
    id,
    sourceType: "spotify",
    sourceId: crypto.randomUUID(),
    targetType: "lexicon",
    targetId: crypto.randomUUID(),
    score: 0.95,
    confidence: "high",
    method: "fuzzy",
    status: "confirmed",
    targetMeta: JSON.stringify({ title: "Lexicon Track", artist: "Lexicon Artist" }),
    ...overrides,
  }).returning().get();
}

function writeAudioFile(name: string, content: string) {
  const dir = mkdtempSync(join(tmpdir(), "tracks-audio-"));
  const filePath = join(dir, name);
  writeFileSync(filePath, Buffer.from(content));
  return filePath;
}

describe("Tracks API", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    freshDb();
    app = createApp();
    mockLexiconGetTrack.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    sqlite.close();
  });

  describe("GET /api/tracks/:id/audio", () => {
    it("streams the confirmed Lexicon match's file", async () => {
      const filePath = writeAudioFile("song.mp3", "ID3-lexicon-bytes");
      const track = insertTrack();
      const match = insertMatch({ sourceId: track.id, targetId: "42" });
      mockLexiconGetTrack.mockResolvedValueOnce({ id: "42", title: "T", artist: "A", filePath });

      const res = await app.request(`/api/tracks/${track.id}/audio`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("audio/mpeg");
      expect(Buffer.from(await res.arrayBuffer()).toString()).toContain("ID3-lexicon-bytes");
      expect(mockLexiconGetTrack).toHaveBeenCalledWith(String(match.targetId));
    });

    it("supports Range requests for seeking", async () => {
      const filePath = writeAudioFile("song.flac", "0123456789");
      const track = insertTrack();
      insertMatch({ sourceId: track.id, targetId: "42" });
      mockLexiconGetTrack.mockResolvedValueOnce({ id: "42", title: "T", artist: "A", filePath });

      const res = await app.request(`/api/tracks/${track.id}/audio`, {
        headers: { range: "bytes=2-5" },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("2345");
    });

    it("uses the most recently updated confirmed match", async () => {
      const filePath = writeAudioFile("newer.mp3", "newer-bytes");
      const track = insertTrack();
      insertMatch({ sourceId: track.id, targetId: "old", updatedAt: 1000 });
      insertMatch({ sourceId: track.id, targetId: "new", updatedAt: 2000 });
      mockLexiconGetTrack.mockResolvedValueOnce({ id: "new", title: "T", artist: "A", filePath });

      const res = await app.request(`/api/tracks/${track.id}/audio`);
      expect(res.status).toBe(200);
      expect(mockLexiconGetTrack).toHaveBeenCalledWith("new");
    });

    it("404s when the track has no confirmed match", async () => {
      const track = insertTrack();
      insertMatch({ sourceId: track.id, status: "pending" });
      insertMatch({ sourceId: track.id, status: "rejected" });

      const res = await app.request(`/api/tracks/${track.id}/audio`);
      expect(res.status).toBe(404);
      expect(mockLexiconGetTrack).not.toHaveBeenCalled();
    });

    it("404s when Lexicon does not resolve the track or the file is gone", async () => {
      const track = insertTrack();
      insertMatch({ sourceId: track.id, targetId: "42" });

      // Lexicon lookup fails (mock resolves null)
      expect((await app.request(`/api/tracks/${track.id}/audio`)).status).toBe(404);

      // Lexicon resolves a path that no longer exists on disk
      mockLexiconGetTrack.mockResolvedValueOnce({ id: "42", title: "T", artist: "A", filePath: "/gone/x.mp3" });
      expect((await app.request(`/api/tracks/${track.id}/audio`)).status).toBe(404);
    });

    it("does not stream soulseek-target matches", async () => {
      const filePath = writeAudioFile("placed.mp3", "placed-bytes");
      const track = insertTrack();
      insertMatch({
        sourceId: track.id,
        targetType: "soulseek",
        targetId: "u:f",
        targetMeta: JSON.stringify({ title: "X", artist: "Y", filePath }),
      });

      const res = await app.request(`/api/tracks/${track.id}/audio`);
      expect(res.status).toBe(404);
    });
  });
});
