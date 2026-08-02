import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { SoulseekSource, MAX_PER_USER } from "../soulseek-source.js";
import * as schema from "../../db/schema.js";
import type { DownloadService } from "../../services/download-service.js";
import type { SoulseekService } from "../../services/soulseek-service.js";
import type { SoulseekConfig, DownloadConfig, LexiconConfig } from "../../config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");

function makeDb() {
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });
  return db;
}

const deps = {
  soulseek: {
    slskdUrl: "http://localhost:5030",
    slskdApiKey: "test",
    searchDelayMs: 0,
    downloadDir: "/tmp/slskd-downloads",
    downloadTimeoutMs: 1_800_000,
    remoteQueueTimeoutMs: 300_000,
    fileScanIntervalMs: 15_000,
  } as SoulseekConfig,
  download: {
    formats: ["flac", "mp3"],
    minBitrate: 320,
    concurrency: 3,
    validationStrictness: "moderate",
  } as DownloadConfig,
  lexicon: {
    url: "http://localhost:48624",
    downloadRoot: "/tmp/test-dl",
    tagCategory: { name: "Spotify Playlists", color: "#1DB954" },
  } as LexiconConfig,
};

function makeSource(overrides: {
  db?: ReturnType<typeof makeDb>;
  downloadService?: Partial<DownloadService>;
  soulseekService?: Partial<SoulseekService>;
} = {}) {
  return new SoulseekSource(deps, {
    db: (overrides.db ?? makeDb()) as never,
    downloadService: (overrides.downloadService ?? {}) as DownloadService,
    soulseekService: (overrides.soulseekService ?? {}) as SoulseekService,
  });
}

function insertDownloadingRow(db: ReturnType<typeof makeDb>, username: string) {
  const track = db
    .insert(schema.tracks)
    .values({
      spotifyId: `sp-${Math.random()}`,
      title: "T",
      artist: "A",
      durationMs: 1000,
    })
    .returning()
    .get();
  db.insert(schema.downloads)
    .values({
      trackId: track.id,
      status: "downloading",
      slskdUsername: username,
      slskdFilename: `file-${Math.random()}.flac`,
    })
    .run();
}

const CANDIDATE = {
  sourceId: "soulseek",
  sourceKey: "alice:@@share\\Music\\Artist\\Album\\01 - Song.flac",
  trackInfo: { title: "Song", artist: "Artist" },
  meta: {
    username: "alice",
    filename: "@@share\\Music\\Artist\\Album\\01 - Song.flac",
    size: 1234,
  },
};

// ===========================================================================
// Tests
// ===========================================================================

describe("SoulseekSource", () => {
  it("identifies as an async source", () => {
    const source = makeSource();
    expect(source.id).toBe("soulseek");
    expect(source.synchronous).toBe(false);
    expect(source.acquireTimeoutMs).toBe(1_800_000);
  });

  describe("isAvailable", () => {
    it("reflects slskd connection state", async () => {
      const isConnected = vi.fn().mockResolvedValue(true);
      const source = makeSource({ soulseekService: { isConnected } });
      expect(await source.isAvailable()).toBe(true);
      isConnected.mockResolvedValue(false);
      expect(await source.isAvailable()).toBe(false);
    });
  });

  describe("search", () => {
    it("converts ranked results to scored SourceCandidates preserving order", async () => {
      const searchAndRank = vi.fn().mockResolvedValue({
        ranked: [
          {
            file: {
              filename: "@@u\\Music\\Daft Punk\\Discovery\\01 - One More Time.flac",
              size: 100,
              username: "alice",
              bitRate: 1411,
              code: "1",
            },
            score: 0.92,
          },
          {
            file: {
              filename: "@@v\\mp3\\Daft Punk - One More Time.mp3",
              size: 50,
              username: "bob",
              bitRate: 320,
              code: "1",
            },
            score: 0.88,
          },
        ],
        diagnostics: "2 candidates",
        strategy: "artist-title",
        strategyLog: [{ label: "artist-title", query: "daft punk one more time", resultCount: 2 }],
      });
      const source = makeSource({ downloadService: { searchAndRank } });

      const candidates = await source.search(
        { title: "One More Time", artist: "Daft Punk" },
        "track-1",
      );

      expect(searchAndRank).toHaveBeenCalledWith(
        { title: "One More Time", artist: "Daft Punk" },
        "track-1",
        0,
      );
      expect(candidates).toHaveLength(2);
      expect(candidates[0].sourceId).toBe("soulseek");
      expect(candidates[0].sourceKey).toBe(
        "alice:@@u\\Music\\Daft Punk\\Discovery\\01 - One More Time.flac",
      );
      expect(candidates[0].score).toBe(0.92);
      expect(candidates[0].localPath).toBeUndefined();
      expect(candidates[0].quality).toEqual({ format: "flac", bitRate: 1411 });
      // Path-derived trackInfo picks up artist from directory structure
      expect(candidates[0].trackInfo.title).toContain("One More Time");
      // Strategy bookkeeping on the first candidate only
      expect(candidates[0].meta.strategy).toBe("artist-title");
      expect(candidates[0].meta.strategyLog).toBeDefined();
      expect(candidates[1].meta.strategyLog).toBeUndefined();
      expect(candidates[1].score).toBe(0.88);
    });

    it("passes strategyIndex through to searchAndRank", async () => {
      const searchAndRank = vi.fn().mockResolvedValue({
        ranked: [],
        diagnostics: "0 results",
        strategyLog: [],
      });
      const source = makeSource({ downloadService: { searchAndRank } });

      await source.search({ title: "T", artist: "A" }, "track-1", { strategyIndex: 2 });
      expect(searchAndRank).toHaveBeenCalledWith({ title: "T", artist: "A" }, "track-1", 2);
    });
  });

  describe("acquire", () => {
    it("defers when the user is at the per-user transfer limit", async () => {
      const db = makeDb();
      for (let i = 0; i < MAX_PER_USER; i++) insertDownloadingRow(db, "alice");
      const download = vi.fn();
      const source = makeSource({ db, soulseekService: { download } });

      const result = await source.acquire(CANDIDATE);
      expect(result.status).toBe("deferred");
      expect(download).not.toHaveBeenCalled();
    });

    it("initiates the transfer and returns pending when the file is not on disk", async () => {
      const download = vi.fn().mockResolvedValue(undefined);
      const findDownloadedFile = vi.fn().mockReturnValue(null);
      const source = makeSource({
        soulseekService: { download },
        downloadService: { findDownloadedFile },
      });

      const result = await source.acquire(CANDIDATE, { playlistName: "My List" });

      expect(download).toHaveBeenCalledWith(
        "alice",
        CANDIDATE.meta.filename,
        1234,
        "/app/downloads/My List",
      );
      expect(result.status).toBe("pending");
    });

    it("returns acquired immediately when the file is already on disk", async () => {
      const download = vi.fn().mockResolvedValue(undefined);
      const findDownloadedFile = vi.fn().mockReturnValue("/tmp/dl/song.flac");
      const source = makeSource({
        soulseekService: { download },
        downloadService: { findDownloadedFile },
      });

      const result = await source.acquire(CANDIDATE, { playlistName: "My List" });
      if (result.status !== "acquired") throw new Error(`Expected acquired, got ${result.status}`);
      expect(result.file.localPath).toBe("/tmp/dl/song.flac");
    });

    it("still returns pending when the initiate call throws (may already be queued)", async () => {
      const download = vi.fn().mockRejectedValue(new Error("409 Conflict"));
      const findDownloadedFile = vi.fn().mockReturnValue(null);
      const source = makeSource({
        soulseekService: { download },
        downloadService: { findDownloadedFile },
      });

      const result = await source.acquire(CANDIDATE);
      expect(result.status).toBe("pending");
    });
  });

  describe("checkAcquisition", () => {
    it("returns ready when the file is on disk and stable", async () => {
      const source = makeSource({
        downloadService: {
          findDownloadedFile: vi.fn().mockReturnValue("/tmp/dl/song.flac"),
          checkFileStable: vi.fn().mockResolvedValue(true),
        },
      });

      const result = await source.checkAcquisition(CANDIDATE, { playlistName: "P" });
      expect(result).toEqual({ state: "ready", localPath: "/tmp/dl/song.flac" });
    });

    it("returns unstable when the file is still being written", async () => {
      const source = makeSource({
        downloadService: {
          findDownloadedFile: vi.fn().mockReturnValue("/tmp/dl/song.flac"),
          checkFileStable: vi.fn().mockResolvedValue(false),
        },
      });

      const result = await source.checkAcquisition(CANDIDATE);
      expect(result.state).toBe("unstable");
    });

    it("returns in_progress within the queue grace period", async () => {
      const getTransfer = vi.fn();
      const source = makeSource({
        downloadService: { findDownloadedFile: vi.fn().mockReturnValue(null) },
        soulseekService: { getTransfer },
      });

      const result = await source.checkAcquisition(CANDIDATE, { elapsedMs: 60_000 });
      expect(result.state).toBe("in_progress");
      expect(getTransfer).not.toHaveBeenCalled();
    });

    it("returns stuck for a remotely-queued transfer past the grace period", async () => {
      const getTransfer = vi.fn().mockResolvedValue({
        id: "t1",
        username: "alice",
        filename: CANDIDATE.meta.filename,
        state: "Queued, Remotely",
        bytesTransferred: 0,
        size: 1234,
        percentComplete: 0,
      });
      const source = makeSource({
        downloadService: { findDownloadedFile: vi.fn().mockReturnValue(null) },
        soulseekService: { getTransfer },
      });

      const result = await source.checkAcquisition(CANDIDATE, { elapsedMs: 400_000 });
      if (result.state !== "stuck") throw new Error(`Expected stuck, got ${result.state}`);
      expect(result.reason).toContain("Queued, Remotely");
    });

    it("returns stuck when the transfer vanished from slskd past the grace period", async () => {
      const source = makeSource({
        downloadService: { findDownloadedFile: vi.fn().mockReturnValue(null) },
        soulseekService: { getTransfer: vi.fn().mockResolvedValue(null) },
      });

      const result = await source.checkAcquisition(CANDIDATE, { elapsedMs: 400_000 });
      expect(result.state).toBe("stuck");
    });

    it("returns in_progress for a transfer with progress past the grace period", async () => {
      const getTransfer = vi.fn().mockResolvedValue({
        id: "t1",
        username: "alice",
        filename: CANDIDATE.meta.filename,
        state: "InProgress",
        bytesTransferred: 500,
        size: 1234,
        percentComplete: 40,
      });
      const source = makeSource({
        downloadService: { findDownloadedFile: vi.fn().mockReturnValue(null) },
        soulseekService: { getTransfer },
      });

      const result = await source.checkAcquisition(CANDIDATE, { elapsedMs: 400_000 });
      expect(result.state).toBe("in_progress");
    });
  });

  describe("candidateFromRow", () => {
    it("rebuilds a candidate from slskd row columns", () => {
      const candidate = SoulseekSource.candidateFromRow({
        sourceKey: "alice:@@share\\a\\b.flac",
        slskdUsername: "alice",
        slskdFilename: "@@share\\a\\b.flac",
      });
      expect(candidate).not.toBeNull();
      expect(candidate!.sourceId).toBe("soulseek");
      expect(candidate!.meta.username).toBe("alice");
    });

    it("returns null when slskd columns are missing", () => {
      expect(SoulseekSource.candidateFromRow({ sourceKey: "x" })).toBeNull();
    });
  });
});
