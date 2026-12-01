import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";
import type { Config } from "../../config.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

let testDb: ReturnType<typeof drizzle<typeof schema>>;
let sqlite: InstanceType<typeof Database>;

vi.mock("../../db/client.js", () => ({
  getDb: () => testDb,
}));

// ---------------------------------------------------------------------------
// Mock services
// ---------------------------------------------------------------------------

const mockMatchPlaylist = vi.fn();
const mockSyncTags = vi.fn();
vi.mock("../../services/sync-pipeline.js", () => {
  function createMockInstance() {
    return {
      matchPlaylist: mockMatchPlaylist,
      syncTags: mockSyncTags,
    };
  }
  const MockSyncPipeline = vi.fn().mockImplementation(() => createMockInstance());
  MockSyncPipeline.fromConfig = vi.fn().mockImplementation(() => createMockInstance());
  return { SyncPipeline: MockSyncPipeline };
});

const mockGetPlaylistTracks = vi.fn().mockResolvedValue([]);
vi.mock("../../services/spotify-service.js", () => ({
  SpotifyService: vi.fn().mockImplementation(function () {
    return {
      getPlaylistTracks: mockGetPlaylistTracks,
    };
  }),
}));

const mockSyncPlaylistTracksFromApi = vi.fn().mockReturnValue({ added: 0, updated: 0 });
const mockRecordSyncResult = vi.fn();
vi.mock("../../services/playlist-service.js", () => ({
  PlaylistService: {
    fromDb: vi.fn().mockImplementation(() => ({
      syncPlaylistTracksFromApi: mockSyncPlaylistTracksFromApi,
      recordSyncResult: mockRecordSyncResult,
    })),
  },
}));

const mockFindDownloadedFile = vi.fn();
const mockCheckFileStable = vi.fn();
const mockVerifyDownload = vi.fn();
const mockMoveToPlaylistFolder = vi.fn();
/** Minimal passing/failing verdicts for mockVerifyDownload. */
const passVerdict = {
  valid: true,
  status: "passed",
  score: 0.9,
  method: "tags",
  detail: { strictness: "moderate", threshold: 0.5, margin: 0.4, winner: null, tags: null },
} as const;
const failVerdict = {
  valid: false,
  status: "failed",
  score: 0.2,
  method: null,
  detail: { strictness: "moderate", threshold: 0.5, margin: null, winner: null, tags: null, reason: "test failure" },
} as const;
const mockSearchAndRank = vi.fn();
const mockCleanupEmptyDirs = vi.fn().mockReturnValue(0);
// Write-through mock: records rejections in the real test DB so
// candidate-rotation filtering behaves like production
const mockRecordRejection = vi.fn(
  async (trackId: string, fileKey: string, reason: string, expiresAt?: number) => {
    testDb
      .insert(schema.rejections)
      .values({
        trackId,
        context: "source_acquisition",
        fileKey,
        reason,
        expiresAt: expiresAt ?? null,
      })
      .onConflictDoNothing()
      .run();
  },
);
vi.mock("../../services/download-service.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../services/download-service.js")>();
  function createMockInstance() {
    return {
      findDownloadedFile: mockFindDownloadedFile,
      checkFileStable: mockCheckFileStable,
      verifyDownload: mockVerifyDownload,
      moveToPlaylistFolder: mockMoveToPlaylistFolder,
      searchAndRank: mockSearchAndRank,
      cleanupEmptyDirs: mockCleanupEmptyDirs,
      recordRejection: mockRecordRejection,
    };
  }
  const MockDownloadService = vi.fn().mockImplementation(() => createMockInstance());
  MockDownloadService.fromDb = vi.fn().mockImplementation(() => createMockInstance());
  return {
    // Keep real helpers (buildFileKey, verdictColumns,
    // trackInfoCandidatesFromFilename, constants) — only the service class
    // itself is mocked. SoulseekSource depends on the helpers at runtime.
    ...actual,
    DownloadService: MockDownloadService,
  };
});

const mockCancelDownload = vi.fn().mockResolvedValue(true);
const mockSlskdDownload = vi.fn().mockResolvedValue(undefined);
const mockGetTransfer = vi.fn().mockResolvedValue(null);
vi.mock("../../services/soulseek-service.js", () => ({
  SoulseekService: vi.fn().mockImplementation(function () {
    return {
      rateLimitedSearch: vi.fn().mockResolvedValue([]),
      isConnected: vi.fn().mockResolvedValue(true),
      waitForConnection: vi.fn().mockResolvedValue(true),
      cancelDownload: mockCancelDownload,
      download: mockSlskdDownload,
      getTransfer: mockGetTransfer,
    };
  }),
}));

const mockLexiconGetTracks = vi.fn().mockResolvedValue([]);
vi.mock("../../services/lexicon-service.js", () => ({
  LexiconService: vi.fn().mockImplementation(function () {
    return {
      getTracks: mockLexiconGetTracks,
    };
  }),
}));

vi.mock("music-metadata", () => ({
  parseFile: vi.fn().mockResolvedValue({
    common: { title: "", artist: "" },
    format: { duration: undefined },
  }),
}));

vi.mock("node:fs", () => ({
  mkdirSync: vi.fn(),
  renameSync: vi.fn(),
  copyFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  existsSync: vi.fn().mockReturnValue(false),
  readdirSync: vi.fn().mockReturnValue([]),
  statSync: vi.fn().mockReturnValue({ mtimeMs: 0, size: 100 }),
  rmdirSync: vi.fn(),
}));

const mockFingerprintVerify = vi.fn();
vi.mock("../../services/fingerprint-service.js", () => ({
  FingerprintService: vi.fn().mockImplementation(function () {
    return { isConfigured: true, verify: mockFingerprintVerify };
  }),
}));

vi.mock("../../search/query-builder.js", () => ({
  generateSearchQueries: vi.fn().mockReturnValue([
    { label: "full", query: "artist title" },
    { label: "title-only", query: "title" },
  ]),
}));

// Mock the source registry: no local sources, but a REAL SoulseekSource when
// requested (its DownloadService/SoulseekService deps resolve to the mocked
// modules above, so tests still drive mockSearchAndRank etc.). The pure
// helpers (parseSourceMeta, candidateFromDownloadRow) stay real.
vi.mock("../../sources/registry.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../sources/registry.js")>();
  const { SoulseekSource } = await vi.importActual<
    typeof import("../../sources/soulseek-source.js")
  >("../../sources/soulseek-source.js");
  const makeSoulseek = (config: any) =>
    new SoulseekSource({
      soulseek: config.soulseek,
      download: config.download,
      lexicon: config.lexicon,
      matching: config.matching,
    });
  return {
    ...actual,
    buildSources: vi.fn().mockImplementation((config: any, opts?: { includeSoulseek?: boolean }) =>
      opts?.includeSoulseek ? [makeSoulseek(config)] : [],
    ),
    getSourceById: vi.fn().mockImplementation((config: any, sourceId: string) =>
      sourceId === "soulseek" ? makeSoulseek(config) : undefined,
    ),
  };
});

const mockFuzzyMatch = vi.hoisted(() => vi.fn().mockReturnValue([]));
vi.mock("../../matching/fuzzy.js", () => ({
  FuzzyMatchStrategy: vi.fn().mockImplementation(function () {
    return { match: mockFuzzyMatch };
  }),
}));

import { handleDownload } from "../handlers/download.js";
import { handleDownloadScan } from "../handlers/download-scan.js";
import { handleWishlistRun } from "../handlers/wishlist-run.js";
import { handleLexiconMatch } from "../handlers/lexicon-match.js";
import { handleLexiconTag } from "../handlers/lexicon-tag.js";
import { handleSearch } from "../handlers/search.js";
import { handleSpotifySync } from "../handlers/spotify-sync.js";
import { handleOrphanRescue } from "../handlers/orphan-rescue.js";
import { handleTransferCompleted, handleTransferFailed } from "../handlers/transfer-event.js";
import { handleValidate } from "../handlers/validate.js";
import { getSourceById } from "../../sources/registry.js";
import { handleLibraryVerify } from "../handlers/library-verify.js";
import { handleWishlistRun } from "../handlers/wishlist-run.js";
import { existsSync, readdirSync } from "node:fs";

// ---------------------------------------------------------------------------
// Test config
// ---------------------------------------------------------------------------
const TEST_CONFIG: Config = {
  spotify: { clientId: "", clientSecret: "", redirectUri: "" },
  lexicon: {
    url: "http://localhost:48624",
    downloadRoot: "/tmp/test-dl",
    tagCategory: { name: "Playlist", color: "#1DB954" },
  },
  soulseek: {
    slskdUrl: "http://localhost:5030",
    slskdApiKey: "test",
    searchDelayMs: 0,
    downloadDir: "/tmp/slskd",
    downloadTimeoutMs: 600_000,
    remoteQueueTimeoutMs: 300_000,
    searchConcurrency: 2,
    fileScanIntervalMs: 15_000,
  },
  matching: {
    autoAcceptThreshold: 0.9,
    reviewThreshold: 0.7,
    notFoundThreshold: 0.65,
    lexiconWeights: { title: 0.3, artist: 0.3, album: 0.15, duration: 0.25 },
    soulseekWeights: { title: 0.3, artist: 0.25, album: 0.1, duration: 0.35 },
  },
  download: {
    formats: ["flac", "mp3"],
    minBitrate: 320,
    concurrency: 2,
    validationStrictness: "moderate",
  },
  jobRunner: { pollIntervalMs: 1000, concurrency: 3, retentionDays: 7 },
  wishlist: { retryIntervalHours: 24, maxRetries: 5 },
  logging: { level: "info", file: false },
  sources: { priority: ["soulseek"], local: {} },
};

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------
function freshDb() {
  sqlite = new Database(":memory:");
  sqlite.pragma("journal_mode = WAL");
  testDb = drizzle(sqlite, { schema });
  migrate(testDb, { migrationsFolder });
}

function seedPlaylist(
  name: string,
  trackData: Array<{ title: string; artist: string; durationMs?: number }>,
) {
  const playlistId = crypto.randomUUID();
  const now = Date.now();

  testDb
    .insert(schema.playlists)
    .values({
      id: playlistId,
      spotifyId: `sp-${playlistId.slice(0, 8)}`,
      name,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const trackIds: string[] = [];
  for (let i = 0; i < trackData.length; i++) {
    const t = trackData[i];
    const trackId = crypto.randomUUID();
    trackIds.push(trackId);

    testDb
      .insert(schema.tracks)
      .values({
        id: trackId,
        spotifyId: `sp-track-${trackId.slice(0, 8)}`,
        title: t.title,
        artist: t.artist,
        durationMs: t.durationMs ?? 200_000,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    testDb
      .insert(schema.playlistTracks)
      .values({
        id: crypto.randomUUID(),
        playlistId,
        trackId,
        position: i,
        addedAt: now,
      })
      .run();
  }

  return { playlistId, trackIds };
}

function makeJob(
  overrides: Partial<schema.NewJob> & { type: schema.JobType },
): schema.Job {
  const id = crypto.randomUUID();
  const now = Date.now();
  const job: schema.NewJob = {
    id,
    status: "running",
    priority: 0,
    payload: null,
    attempt: 0,
    maxAttempts: 3,
    createdAt: now,
    startedAt: now,
    ...overrides,
  };
  return testDb.insert(schema.jobs).values(job).returning().get();
}

function seedDownload(
  overrides: Partial<schema.NewDownload & { id: string }> & {
    /** Legacy-style seed args — converted to sourceKey/sourceMeta. */
    slskdUsername?: string;
    slskdFilename?: string;
  },
) {
  const { slskdUsername, slskdFilename, ...rest } = overrides;
  const id = rest.id ?? crypto.randomUUID();
  const now = Date.now();
  const sourceFields =
    slskdUsername && slskdFilename
      ? {
          sourceId: "soulseek",
          sourceKey: `${slskdUsername}:${slskdFilename}`,
          sourceMeta: JSON.stringify({ username: slskdUsername, filename: slskdFilename }),
        }
      : {};
  testDb
    .insert(schema.downloads)
    .values({
      id,
      trackId: "t1",
      status: "downloading",
      origin: "not_found",
      createdAt: now,
      startedAt: now,
      ...sourceFields,
      ...rest,
    })
    .run();
  return id;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("Handler Details", () => {
  beforeEach(() => {
    freshDb();
    vi.clearAllMocks();
  });

  afterEach(() => {
    sqlite.close();
  });

  // =========================================================================
  // download-scan handler
  // =========================================================================
  describe("handleDownloadScan", () => {
    it("completes with scanned:0 when no pending downloads", async () => {
      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      const result = JSON.parse(updated!.result!);
      expect(result.scanned).toBe(0);
      expect(result.completed).toBe(0);
      expect(result.timedOut).toBe(0);
    });

    it("finds completed file, validates, moves, marks done", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: Date.now(),
      });

      mockFindDownloadedFile.mockReturnValue("/tmp/slskd/Song A.flac");
      mockCheckFileStable.mockResolvedValue(true);
      mockVerifyDownload.mockResolvedValue(passVerdict);
      mockMoveToPlaylistFolder.mockReturnValue("/tmp/test-dl/TestPL/Song A.flac");

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      const result = JSON.parse(updated!.result!);
      expect(result.scanned).toBe(1);
      expect(result.completed).toBe(1);
      expect(result.timedOut).toBe(0);

      // Download row should be marked done
      const downloads = testDb.select().from(schema.downloads).all();
      expect(downloads[0].status).toBe("done");
      expect(downloads[0].filePath).toBe("/tmp/test-dl/TestPL/Song A.flac");
    });

    it("file not found, not timed out yet — stays downloading", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: Date.now(), // just started — no timeout
      });

      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.scanned).toBe(1);
      expect(result.completed).toBe(0);
      expect(result.timedOut).toBe(0);

      // Download should still be in downloading state
      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("downloading");
    });

    it("file not found, past timeout — marks failed and creates search job", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      // Started long ago — well past the 600s timeout
      const longAgo = Date.now() - 900_000;
      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: longAgo,
        createdAt: longAgo,
      });

      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.scanned).toBe(1);
      expect(result.completed).toBe(0);
      expect(result.timedOut).toBe(1);

      // Download should be marked failed
      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("failed");
      expect(dl[0].error).toContain("timed out");

      // A new search job should have been created
      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();
      expect(searchJobs.length).toBe(1);
      const searchPayload = JSON.parse(searchJobs[0].payload!);
      expect(searchPayload.trackId).toBe(trackIds[0]);
      expect(searchPayload.playlistId).toBe(playlistId);

      // The timed-out file must be cooldown-rejected so the retry search
      // picks a different source (prevents the infinite same-source loop)
      expect(mockRecordRejection).toHaveBeenCalledWith(
        trackIds[0],
        "user1:@@user1\\music\\Song A.flac",
        expect.stringContaining("timed out"),
        expect.any(Number),
      );
      const expiry = mockRecordRejection.mock.calls[0][3];
      expect(expiry).toBeGreaterThan(Date.now());

      // The stale slskd transfer must be cancelled
      expect(mockCancelDownload).toHaveBeenCalledWith(
        "user1",
        "@@user1\\music\\Song A.flac",
      );
    });

    it("gives up early on a transfer stuck remotely queued (bg53)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      // 400s elapsed: past remoteQueueTimeout (300s), well before full timeout (600s)
      const startedAt = Date.now() - 400_000;
      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt,
        createdAt: startedAt,
        candidates: JSON.stringify([
          { filename: "@@user1\\music\\Song A.flac", size: 1000, username: "user1" },
          { filename: "@@user2\\music\\Song A.flac", size: 1200, username: "user2" },
        ]),
      });
      mockFindDownloadedFile.mockReturnValue(null);
      mockGetTransfer.mockResolvedValueOnce({
        id: "t1", username: "user1", filename: "@@user1\\music\\Song A.flac",
        state: "Queued, Remotely", bytesTransferred: 0, size: 1000, percentComplete: 0,
      });

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("failed");
      expect(dl[0].error).toContain("Queued, Remotely");
      expect(mockCancelDownload).toHaveBeenCalled();
      expect(mockRecordRejection).toHaveBeenCalledWith(
        trackIds[0],
        "user1:@@user1\\music\\Song A.flac",
        expect.stringContaining("Stuck"),
        expect.any(Number),
      );

      // Rotated to the next candidate — download job, no re-search
      const downloadJobs = testDb
        .select().from(schema.jobs)
        .where(eq(schema.jobs.type, "download")).all();
      expect(downloadJobs.length).toBe(1);
      expect(JSON.parse(downloadJobs[0].payload!).file.username).toBe("user2");
    });

    it("leaves a progressing transfer alone before the full timeout (bg53)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      const startedAt = Date.now() - 400_000;
      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt,
        createdAt: startedAt,
      });
      mockFindDownloadedFile.mockReturnValue(null);
      mockGetTransfer.mockResolvedValueOnce({
        id: "t1", username: "user1", filename: "@@user1\\music\\Song A.flac",
        state: "InProgress", bytesTransferred: 5_000_000, size: 50_000_000, percentComplete: 10,
      });

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("downloading");
      expect(mockCancelDownload).not.toHaveBeenCalled();
    });

    it("gives up early when the transfer vanished from slskd (bg53)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      const startedAt = Date.now() - 400_000;
      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt,
        createdAt: startedAt,
      });
      mockFindDownloadedFile.mockReturnValue(null);
      mockGetTransfer.mockResolvedValueOnce(null);

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("failed");
      expect(dl[0].error).toContain("missing from slskd");
    });

    it("rotates to the next stored candidate on timeout instead of re-searching", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      const longAgo = Date.now() - 900_000;
      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: longAgo,
        createdAt: longAgo,
        candidates: JSON.stringify([
          { filename: "@@user1\\music\\Song A.flac", size: 1000, username: "user1" },
          { filename: "@@user2\\music\\Song A.flac", size: 1200, username: "user2" },
        ]),
      });
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      // Download job for the NEXT candidate — no re-search
      const downloadJobs = testDb
        .select().from(schema.jobs)
        .where(eq(schema.jobs.type, "download")).all();
      expect(downloadJobs.length).toBe(1);
      const payload = JSON.parse(downloadJobs[0].payload!);
      expect(payload.candidates.map((c: any) => c.username)).toEqual(["user2"]);
      expect(payload.file.username).toBe("user2");

      const searchJobs = testDb
        .select().from(schema.jobs)
        .where(eq(schema.jobs.type, "search")).all();
      expect(searchJobs.length).toBe(0);
    });

    it("timeout rejection is a cooldown, and scanner proceeds if cancel fails", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song B", artist: "Artist B" },
      ]);

      const longAgo = Date.now() - 900_000;
      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user2",
        slskdFilename: "@@user2\\music\\Song B.flac",
        startedAt: longAgo,
        createdAt: longAgo,
      });

      mockFindDownloadedFile.mockReturnValue(null);
      mockCancelDownload.mockResolvedValueOnce(false); // cancel is best-effort

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      // Rejection still recorded and job still completes despite failed cancel
      expect(mockRecordRejection).toHaveBeenCalled();
      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.timedOut).toBe(1);
    });
  });

  // =========================================================================
  // download handler
  // =========================================================================
  describe("handleDownload", () => {
    function downloadPayload(trackId: string, playlistId: string | null, username = "uploader1") {
      return JSON.stringify({
        trackId,
        playlistId,
        title: "Song A",
        artist: "Artist A",
        file: {
          filename: `@@${username}\\music\\Song A.flac`,
          size: 1000,
          username,
        },
        score: 0.95,
      });
    }

    it("inserts a downloading row when none exists", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download", payload: downloadPayload(trackIds[0], playlistId) });
      await handleDownload(job, TEST_CONFIG);

      const rows = testDb.select().from(schema.downloads).all();
      expect(rows.length).toBe(1);
      expect(rows[0].status).toBe("downloading");
      expect(JSON.parse(rows[0].sourceMeta!).username).toBe("uploader1");
      expect(rows[0].sourceId).toBe("soulseek");
    });

    // v5af: a playlist deleted while its jobs waited. The downloads row can't
    // be written (foreign key), so the job used to fetch the file from
    // Soulseek and then fail, every hour.
    it("skips before contacting any source when the playlist no longer exists (v5af)", async () => {
      const { trackIds } = seedPlaylist("TestPL", [{ title: "Song A", artist: "Artist A" }]);
      vi.mocked(getSourceById).mockClear();

      const job = makeJob({ type: "download", payload: downloadPayload(trackIds[0], crypto.randomUUID()) });
      await handleDownload(job, TEST_CONFIG);

      const updated = testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!;
      expect(updated.status).toBe("done");
      expect(JSON.parse(updated.result!).status).toBe("playlist_gone");
      expect(getSourceById).not.toHaveBeenCalled();
      expect(testDb.select().from(schema.downloads).all()).toHaveLength(0);
    });

    it("still downloads a track with no playlist (v5af)", async () => {
      const { trackIds } = seedPlaylist("TestPL", [{ title: "Song A", artist: "Artist A" }]);
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download", payload: downloadPayload(trackIds[0], null) });
      await handleDownload(job, TEST_CONFIG);

      const rows = testDb.select().from(schema.downloads).all();
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("downloading");
      expect(rows[0].playlistId).toBeNull();
    });

    it("reuses an existing wishlisted row instead of inserting a duplicate", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      const existingId = seedDownload({
        trackId: trackIds[0],
        playlistId,
        status: "wishlisted",
        error: "No viable results",
      });
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download", payload: downloadPayload(trackIds[0], playlistId) });
      await handleDownload(job, TEST_CONFIG);

      const rows = testDb.select().from(schema.downloads).all();
      expect(rows.length).toBe(1);
      expect(rows[0].id).toBe(existingId);
      expect(rows[0].status).toBe("downloading");
      expect(rows[0].error).toBeNull();
    });

    it("converges duplicate non-done rows down to one", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      seedDownload({ trackId: trackIds[0], playlistId, status: "failed", createdAt: Date.now() - 3000 });
      seedDownload({ trackId: trackIds[0], playlistId, status: "failed", createdAt: Date.now() - 2000 });
      seedDownload({ trackId: trackIds[0], playlistId, status: "wishlisted", createdAt: Date.now() - 1000 });
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download", payload: downloadPayload(trackIds[0], playlistId) });
      await handleDownload(job, TEST_CONFIG);

      const rows = testDb.select().from(schema.downloads).all();
      expect(rows.length).toBe(1);
      expect(rows[0].status).toBe("downloading");
    });

    it("converges rows with no playlist too (e5pl)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      seedDownload({ trackId: trackIds[0], playlistId: null, status: "failed", createdAt: Date.now() - 2000 });
      seedDownload({ trackId: trackIds[0], playlistId: null, status: "wishlisted", createdAt: Date.now() - 1000 });
      const other = seedDownload({ trackId: trackIds[0], playlistId, status: "wishlisted" });
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download", payload: downloadPayload(trackIds[0], null) });
      await handleDownload(job, TEST_CONFIG);

      const rows = testDb.select().from(schema.downloads).all();
      expect(rows.length).toBe(2);
      expect(rows.find((r) => r.playlistId === null)!.status).toBe("downloading");
      expect(rows.find((r) => r.playlistId === playlistId)!.id).toBe(other);
    });

    it("does not touch done rows", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      seedDownload({ trackId: trackIds[0], playlistId, status: "done", filePath: "/final/song.flac" });
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({ type: "download", payload: downloadPayload(trackIds[0], playlistId) });
      await handleDownload(job, TEST_CONFIG);

      const rows = testDb.select().from(schema.downloads).all();
      expect(rows.length).toBe(2);
      const statuses = rows.map((r) => r.status).sort();
      expect(statuses).toEqual(["done", "downloading"]);
    });

    it("skips rejected candidates and downloads the next viable one", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      // u1's file was cooldown-rejected (e.g. earlier timeout)
      testDb.insert(schema.rejections).values({
        trackId: trackIds[0],
        context: "source_acquisition",
        fileKey: "u1:@@u1\\music\\Song A.flac",
        reason: "Download timed out",
        expiresAt: Date.now() + 3600_000,
      }).run();
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({
        type: "download",
        payload: JSON.stringify({
          trackId: trackIds[0], playlistId,
          title: "Song A", artist: "Artist A",
          candidates: [
            { filename: "@@u1\\music\\Song A.flac", size: 1000, username: "u1" },
            { filename: "@@u2\\music\\Song A.flac", size: 1200, username: "u2" },
          ],
        }),
      });
      await handleDownload(job, TEST_CONFIG);

      // u2 was picked; the stored candidate list excludes the rejected u1
      const row = testDb.select().from(schema.downloads).all()[0];
      expect(JSON.parse(row.sourceMeta!).username).toBe("u2");
      expect(JSON.parse(row.candidates!).map((c: any) => c.username)).toEqual(["u2"]);
      expect(mockSlskdDownload).toHaveBeenCalledWith(
        "u2", "@@u2\\music\\Song A.flac", 1200, expect.any(String),
      );
    });

    it("creates a search job when every candidate is rejected", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      testDb.insert(schema.rejections).values({
        trackId: trackIds[0],
        context: "source_acquisition",
        fileKey: "u1:@@u1\\music\\Song A.flac",
        reason: "validation_failed",
      }).run();

      const job = makeJob({
        type: "download",
        payload: JSON.stringify({
          trackId: trackIds[0], playlistId,
          title: "Song A", artist: "Artist A",
          candidates: [
            { filename: "@@u1\\music\\Song A.flac", size: 1000, username: "u1" },
          ],
        }),
      });
      await handleDownload(job, TEST_CONFIG);

      // No download row; search job created instead
      expect(testDb.select().from(schema.downloads).all().length).toBe(0);
      const searchJobs = testDb
        .select().from(schema.jobs)
        .where(eq(schema.jobs.type, "search")).all();
      expect(searchJobs.length).toBe(1);
      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.rotatedTo).toBe("search");
    });

    it("picks a candidate from another user when the first is at the per-user limit", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
        { title: "Song B", artist: "Artist B" },
        { title: "Song C", artist: "Artist C" },
      ]);
      seedDownload({
        trackId: trackIds[0], playlistId, status: "downloading",
        slskdUsername: "busyuser", slskdFilename: "@@busyuser\\a.flac",
      });
      seedDownload({
        trackId: trackIds[1], playlistId, status: "downloading",
        slskdUsername: "busyuser", slskdFilename: "@@busyuser\\b.flac",
      });
      mockFindDownloadedFile.mockReturnValue(null);

      const job = makeJob({
        type: "download",
        payload: JSON.stringify({
          trackId: trackIds[2], playlistId,
          title: "Song C", artist: "Artist C",
          candidates: [
            { filename: "@@busyuser\\music\\Song C.flac", size: 1000, username: "busyuser" },
            { filename: "@@calmuser\\music\\Song C.flac", size: 1100, username: "calmuser" },
          ],
        }),
      });
      await handleDownload(job, TEST_CONFIG);

      // No deferral — the calm user's candidate was picked directly
      const jobRow = testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get();
      expect(jobRow!.status).toBe("done");
      const dl = testDb
        .select().from(schema.downloads)
        .where(eq(schema.downloads.trackId, trackIds[2])).get();
      expect(JSON.parse(dl!.sourceMeta!).username).toBe("calmuser");
    });

    it("defers via runAfter when the per-user limit is reached, without decaying priority", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
        { title: "Song B", artist: "Artist B" },
        { title: "Song C", artist: "Artist C" },
      ]);
      // Two active downloads from the same user
      seedDownload({
        trackId: trackIds[0], playlistId, status: "downloading",
        slskdUsername: "busyuser", slskdFilename: "@@busyuser\\a.flac",
      });
      seedDownload({
        trackId: trackIds[1], playlistId, status: "downloading",
        slskdUsername: "busyuser", slskdFilename: "@@busyuser\\b.flac",
      });

      const job = makeJob({
        type: "download",
        priority: 4,
        payload: downloadPayload(trackIds[2], playlistId, "busyuser"),
      });
      const before = Date.now();
      await handleDownload(job, TEST_CONFIG);

      const row = testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get();
      expect(row!.status).toBe("queued");
      expect(row!.priority).toBe(4); // no decay
      expect(row!.runAfter).toBeGreaterThan(before); // deferred, not busy-looping
      // No third download row created for busyuser
      const dls = testDb.select().from(schema.downloads).all();
      expect(dls.filter((d) => d.status === "downloading").length).toBe(2);
    });
  });

  // =========================================================================
  // wishlist-run handler — done guard
  // =========================================================================
  describe("handleWishlistRun done guard", () => {
    it("skips and deletes wishlisted rows whose track has a confirmed Lexicon match (bg56)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      testDb.insert(schema.matches).values({
        id: crypto.randomUUID(),
        sourceType: "spotify",
        sourceId: trackIds[0],
        targetType: "lexicon",
        targetId: "lex-9",
        score: 1.0,
        confidence: "high",
        method: "fuzzy",
        status: "confirmed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).run();
      seedDownload({
        trackId: trackIds[0], playlistId, status: "wishlisted",
        wishlistRetries: 1, nextRetryAt: Date.now() - 1000,
      });

      const job = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(job, TEST_CONFIG);

      expect(testDb.select().from(schema.downloads).all().length).toBe(0);
      const searchJobs = testDb
        .select().from(schema.jobs)
        .where(eq(schema.jobs.type, "search")).all();
      expect(searchJobs.length).toBe(0);
      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.alreadyMatched).toBe(1);
    });

    it("skips and deletes wishlisted rows whose track+playlist already has a done row", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
        { title: "Song B", artist: "Artist B" },
      ]);

      // Track A: stale wishlisted row + a done row (already downloaded).
      // Confirmed match with a "live" target so bg68's library-wide
      // reconcile sweep (also run by handleWishlistRun) leaves the done
      // row alone — this test is about the OTHER (duplicate-row) guard.
      seedDownload({
        trackId: trackIds[0], playlistId, status: "wishlisted",
        wishlistRetries: 1, nextRetryAt: Date.now() - 1000,
      });
      seedDownload({
        trackId: trackIds[0], playlistId, status: "done",
        filePath: "/final/Song A.flac", completedAt: Date.now() - 5000,
      });
      testDb.insert(schema.matches).values({
        id: crypto.randomUUID(),
        sourceType: "spotify",
        sourceId: trackIds[0],
        targetType: "lexicon",
        targetId: "lex-a",
        score: 1,
        confidence: "high",
        method: "fuzzy",
        status: "confirmed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).run();
      mockLexiconGetTracks.mockResolvedValueOnce([{ id: "lex-a", title: "Song A", artist: "Artist A" }]);

      // Track B: legitimately wishlisted, due for retry
      seedDownload({
        trackId: trackIds[1], playlistId, status: "wishlisted",
        wishlistRetries: 1, nextRetryAt: Date.now() - 1000,
      });

      const job = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(job, TEST_CONFIG);

      // Track A's stale wishlisted row deleted; done row untouched
      const aRows = testDb
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.trackId, trackIds[0]))
        .all();
      expect(aRows.length).toBe(1);
      expect(aRows[0].status).toBe("done");

      // Only track B got a search job
      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();
      expect(searchJobs.length).toBe(1);
      expect(JSON.parse(searchJobs[0].payload!).trackId).toBe(trackIds[1]);

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.alreadyDone).toBe(1);
      expect(result.searchesCreated).toBe(1);
    });
  });

  // =========================================================================
  // lexicon-match handler
  // =========================================================================
  describe("handleLexiconMatch", () => {
    it("calls syncPipeline.matchPlaylist and completes with playlistName", async () => {
      const { playlistId } = seedPlaylist("Deep House", [
        { title: "Track 1", artist: "DJ A" },
      ]);

      mockMatchPlaylist.mockResolvedValue({
        playlistName: "Deep House",
        confirmed: [{ dbTrackId: "t1", lexiconTrackId: "lex1" }],
        pending: [],
        notFound: [],
        total: 1,
        tagged: 1,
      });

      const job = makeJob({
        type: "lexicon_match",
        payload: JSON.stringify({ playlistId }),
      });

      await handleLexiconMatch(job, TEST_CONFIG);

      expect(mockMatchPlaylist).toHaveBeenCalledWith(playlistId);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      const result = JSON.parse(updated!.result!);
      expect(result.playlistName).toBe("Deep House");
      expect(result.confirmed).toBe(1);
      expect(result.notFound).toBe(0);
    });

    it("creates search jobs for not-found tracks", async () => {
      const { playlistId, trackIds } = seedPlaylist("Techno", [
        { title: "Missing", artist: "Unknown" },
      ]);

      mockMatchPlaylist.mockResolvedValue({
        playlistName: "Techno",
        confirmed: [],
        pending: [],
        notFound: [
          {
            dbTrackId: trackIds[0],
            track: { title: "Missing", artist: "Unknown", durationMs: 200_000 },
          },
        ],
        total: 1,
        tagged: 0,
      });

      const job = makeJob({
        type: "lexicon_match",
        payload: JSON.stringify({ playlistId }),
      });

      await handleLexiconMatch(job, TEST_CONFIG);

      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();

      expect(searchJobs.length).toBe(1);
      expect(searchJobs[0].parentJobId).toBe(job.id);
      const payload = JSON.parse(searchJobs[0].payload!);
      expect(payload.trackId).toBe(trackIds[0]);
      expect(payload.title).toBe("Missing");
    });

    it("uses playlistName from payload when provided", async () => {
      const { playlistId } = seedPlaylist("DB Name", [
        { title: "T1", artist: "A1" },
      ]);

      mockMatchPlaylist.mockResolvedValue({
        playlistName: "DB Name",
        confirmed: [],
        pending: [],
        notFound: [],
        total: 1,
        tagged: 0,
      });

      const job = makeJob({
        type: "lexicon_match",
        payload: JSON.stringify({ playlistId, playlistName: "Override Name" }),
      });

      await handleLexiconMatch(job, TEST_CONFIG);

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.playlistName).toBe("Override Name");
    });
  });

  // =========================================================================
  // lexicon-tag handler
  // =========================================================================
  describe("handleLexiconTag", () => {
    it("calls syncPipeline.syncTags for confirmed matches", async () => {
      const { playlistId, trackIds } = seedPlaylist("House", [
        { title: "Tagged Song", artist: "DJ B" },
      ]);

      // Insert a confirmed match
      testDb
        .insert(schema.matches)
        .values({
          id: crypto.randomUUID(),
          sourceType: "spotify",
          sourceId: trackIds[0],
          targetType: "lexicon",
          targetId: "lex-789",
          score: 0.95,
          confidence: "high",
          method: "fuzzy",
          status: "confirmed",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();

      mockSyncTags.mockResolvedValue({ tagged: 1, skipped: 0 });

      const job = makeJob({
        type: "lexicon_tag",
        payload: JSON.stringify({ playlistId }),
      });

      await handleLexiconTag(job, TEST_CONFIG);

      expect(mockSyncTags).toHaveBeenCalledWith(
        "House",
        expect.arrayContaining([
          expect.objectContaining({
            dbTrackId: trackIds[0],
            lexiconTrackId: "lex-789",
          }),
        ]),
      );

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      expect(JSON.parse(updated!.result!).tagged).toBe(1);
    });

    it("completes with tagged:0 when no confirmed matches exist", async () => {
      const { playlistId } = seedPlaylist("Empty", [
        { title: "No Match", artist: "Nobody" },
      ]);

      const job = makeJob({
        type: "lexicon_tag",
        payload: JSON.stringify({ playlistId }),
      });

      await handleLexiconTag(job, TEST_CONFIG);

      expect(mockSyncTags).not.toHaveBeenCalled();
      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.tagged).toBe(0);
    });

    it("throws when playlist not found", async () => {
      const job = makeJob({
        type: "lexicon_tag",
        payload: JSON.stringify({ playlistId: "nonexistent" }),
      });

      await expect(handleLexiconTag(job, TEST_CONFIG)).rejects.toThrow(
        "Playlist not found: nonexistent",
      );
    });
  });

  // =========================================================================
  // search handler
  // =========================================================================
  describe("handleSearch", () => {
    it("successful search creates download job", async () => {
      mockSearchAndRank.mockResolvedValue({
        ranked: [
          {
            file: {
              filename: "@@user1\\music\\Artist - Title.flac",
              size: 50_000_000,
              username: "user1",
              bitRate: 1411,
            },
            score: 0.85,
          },
        ],
        diagnostics: "",
        strategy: "full",
        strategyLog: [{ label: "full", query: "Artist Title", resultCount: 3 }],
      });

      const { playlistId } = seedPlaylist("PL", []);
      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: "t1",
          playlistId,
          title: "Title",
          artist: "Artist",
          durationMs: 200_000,
          queryIndex: 0,
        }),
      });

      await handleSearch(job, TEST_CONFIG);

      // Job should be completed
      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();
      expect(updated!.status).toBe("done");

      const result = JSON.parse(updated!.result!);
      expect(result.strategy).toBe("full");
      expect(result.bestScore).toBe(0.85);

      // A download job should have been created
      const downloadJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "download"))
        .all();
      expect(downloadJobs.length).toBe(1);
      expect(downloadJobs[0].parentJobId).toBe(job.id);

      const dlPayload = JSON.parse(downloadJobs[0].payload!);
      expect(dlPayload.trackId).toBe("t1");
      expect(dlPayload.file.username).toBe("user1");
    });

    it("skips without searching when the playlist no longer exists (v5af)", async () => {
      mockSearchAndRank.mockClear();
      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: "t1", playlistId: crypto.randomUUID(), title: "Title", artist: "Artist", queryIndex: 0,
        }),
      });

      await handleSearch(job, TEST_CONFIG);

      const updated = testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!;
      expect(updated.status).toBe("done");
      expect(JSON.parse(updated.result!).status).toBe("playlist_gone");
      expect(mockSearchAndRank).not.toHaveBeenCalled();
      expect(testDb.select().from(schema.downloads).all()).toHaveLength(0);
      expect(testDb.select().from(schema.jobs).where(eq(schema.jobs.type, "download")).all()).toHaveLength(0);
    });

    it("passes top candidates (max 5) to the download job for rotation", async () => {
      const makeRanked = (username: string, score: number) => ({
        file: {
          filename: `@@${username}\\music\\Artist - Title.flac`,
          size: 1000,
          username,
          bitRate: 320,
        },
        score,
      });
      mockSearchAndRank.mockResolvedValue({
        ranked: [
          makeRanked("u1", 0.95),
          makeRanked("u2", 0.9),
          makeRanked("u3", 0.85),
          makeRanked("u4", 0.8),
          makeRanked("u5", 0.75),
          makeRanked("u6", 0.7),
          makeRanked("low", 0.2), // below viability — must be excluded
        ],
        diagnostics: "",
        strategy: "full",
        strategyLog: [],
      });

      const { playlistId } = seedPlaylist("PL", []);
      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: "t1", playlistId, title: "Title", artist: "Artist", queryIndex: 0,
        }),
      });
      await handleSearch(job, TEST_CONFIG);

      const dlJob = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "download"))
        .get();
      const dlPayload = JSON.parse(dlJob!.payload!);
      expect(dlPayload.candidates.map((c: any) => c.username)).toEqual([
        "u1", "u2", "u3", "u4", "u5",
      ]);
      expect(dlPayload.file.username).toBe("u1");
    });

    it("skips the search when the track has a confirmed Lexicon match (bg56)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Lou's Tune - Live Version", artist: "DARGZ" },
      ]);
      testDb.insert(schema.matches).values({
        id: crypto.randomUUID(),
        sourceType: "spotify",
        sourceId: trackIds[0],
        targetType: "lexicon",
        targetId: "lex-1",
        score: 1.0,
        confidence: "high",
        method: "fuzzy",
        status: "confirmed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).run();
      // Stale wishlisted row that should be cleaned
      seedDownload({ trackId: trackIds[0], playlistId, status: "wishlisted" });

      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: trackIds[0], playlistId, title: "Lou's Tune - Live Version", artist: "DARGZ", queryIndex: 0,
        }),
      });
      await handleSearch(job, TEST_CONFIG);

      expect(mockSearchAndRank).not.toHaveBeenCalled();
      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.skipped).toBe("already_matched");
      expect(result.rowsCleaned).toBe(1);
      expect(testDb.select().from(schema.downloads).all().length).toBe(0);
    });

    it("cleans rows with no playlist when the track has a confirmed Lexicon match (e5pl)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Lou's Tune", artist: "DARGZ" },
      ]);
      testDb.insert(schema.matches).values({
        id: crypto.randomUUID(),
        sourceType: "spotify",
        sourceId: trackIds[0],
        targetType: "lexicon",
        targetId: "lex-1",
        score: 1.0,
        confidence: "high",
        method: "fuzzy",
        status: "confirmed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).run();
      seedDownload({ trackId: trackIds[0], playlistId: null, status: "wishlisted" });
      const other = seedDownload({ trackId: trackIds[0], playlistId, status: "wishlisted" });

      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: trackIds[0], playlistId: null, title: "Lou's Tune", artist: "DARGZ", queryIndex: 0,
        }),
      });
      await handleSearch(job, TEST_CONFIG);

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.rowsCleaned).toBe(1);
      expect(testDb.select().from(schema.downloads).all().map((r) => r.id)).toEqual([other]);
    });

    it("version-strict search (iva7): ignores the confirmed match, keeps only the requested version", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [{ title: "Aftermath", artist: "Pryda" }]);
      testDb.insert(schema.matches).values({
        id: crypto.randomUUID(),
        sourceType: "spotify",
        sourceId: trackIds[0],
        targetType: "lexicon",
        targetId: "lex-standin",
        score: 1.0,
        confidence: "high",
        method: "placed",
        status: "confirmed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).run();
      const ranked = (username: string, name: string, score: number) => ({
        file: { filename: `@@${username}\\music\\${name}.mp3`, size: 1000, username, bitRate: 320 },
        score,
      });
      mockSearchAndRank.mockResolvedValue({
        ranked: [
          ranked("u1", "Pryda - Aftermath (Extended Mix)", 0.95),
          ranked("u2", "Pryda - Aftermath", 0.9),
        ],
        diagnostics: "",
        strategy: "full",
        strategyLog: [],
      });

      const payload = { trackId: trackIds[0], playlistId, title: "Aftermath", artist: "Pryda", queryIndex: 0, upgradeOf: "dl-standin" };
      await handleSearch(makeJob({ type: "search", payload: JSON.stringify(payload) }), TEST_CONFIG);

      const dlPayload = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.type, "download")).get()!.payload!,
      );
      expect(dlPayload.candidates.map((c: any) => c.username)).toEqual(["u2"]);
      expect(dlPayload.upgradeOf).toBe("dl-standin");
    });

    it("version-strict search with no requested version completes without touching the wishlist", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [{ title: "Aftermath", artist: "Pryda" }]);
      mockSearchAndRank.mockResolvedValue({
        ranked: [
          {
            file: { filename: "@@u1\\music\\Pryda - Aftermath (Extended Mix).mp3", size: 1000, username: "u1", bitRate: 320 },
            score: 0.95,
          },
        ],
        diagnostics: "",
        strategy: "full",
        strategyLog: [],
      });

      const job = makeJob({
        type: "search",
        payload: JSON.stringify({ trackId: trackIds[0], playlistId, title: "Aftermath", artist: "Pryda", queryIndex: 0, upgradeOf: "dl-standin" }),
      });
      await handleSearch(job, TEST_CONFIG);

      const done = testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!;
      expect(done.status).toBe("done");
      expect(JSON.parse(done.result!)).toMatchObject({ upgradeOf: "dl-standin", found: false });
      expect(testDb.select().from(schema.downloads).all()).toHaveLength(0);
      expect(testDb.select().from(schema.jobs).where(eq(schema.jobs.type, "download")).all()).toHaveLength(0);
    });

    it("a rejected match does NOT block the search (Reject & Download flow)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Title", artist: "Artist" },
      ]);
      testDb.insert(schema.matches).values({
        id: crypto.randomUUID(),
        sourceType: "spotify",
        sourceId: trackIds[0],
        targetType: "lexicon",
        targetId: "lex-2",
        score: 0.8,
        confidence: "review",
        method: "fuzzy",
        status: "rejected",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).run();
      mockSearchAndRank.mockResolvedValue({ ranked: [], diagnostics: "0 results", strategyLog: [] });

      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: trackIds[0], playlistId, title: "Title", artist: "Artist", queryIndex: 0,
        }),
      });
      await handleSearch(job, TEST_CONFIG);

      expect(mockSearchAndRank).toHaveBeenCalled();
    });

    it("passes queryIndex to searchAndRank as the resume start index", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Title", artist: "Artist" },
      ]);
      mockSearchAndRank.mockResolvedValue({
        ranked: [],
        diagnostics: "0 results",
        strategyLog: [],
      });

      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: trackIds[0], playlistId, title: "Title", artist: "Artist", queryIndex: 1,
        }),
      });
      await handleSearch(job, TEST_CONFIG);

      expect(mockSearchAndRank).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Title" }),
        trackIds[0],
        1,
      );
    });

    it("no results fails the job", async () => {
      // Seed track and playlist so the wishlist insert satisfies FK constraints
      const { trackIds, playlistId } = seedPlaylist("SearchPL", [
        { title: "Title", artist: "Artist" },
      ]);

      mockSearchAndRank.mockResolvedValue({
        ranked: [],
        diagnostics: "0 results from soulseek",
        strategy: undefined,
        strategyLog: [{ label: "full", query: "Artist Title", resultCount: 0 }],
      });

      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: trackIds[0],
          playlistId,
          title: "Title",
          artist: "Artist",
          durationMs: 200_000,
          queryIndex: 0,
        }),
      });

      await handleSearch(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();
      expect(updated!.status).toBe("failed");
      expect(updated!.error).toContain("No viable results");
    });

    it("low-scoring results also fail the job", async () => {
      // Seed track and playlist so the wishlist insert satisfies FK constraints
      const { trackIds, playlistId } = seedPlaylist("SearchPL", [
        { title: "Title", artist: "Artist" },
      ]);

      mockSearchAndRank.mockResolvedValue({
        ranked: [
          {
            file: {
              filename: "@@user1\\music\\Wrong.mp3",
              size: 5_000_000,
              username: "user1",
              bitRate: 128,
            },
            score: 0.2,
          },
        ],
        diagnostics: "best score too low",
        strategy: undefined,
        strategyLog: [{ label: "full", query: "Artist Title", resultCount: 1 }],
      });

      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: trackIds[0],
          playlistId,
          title: "Title",
          artist: "Artist",
          durationMs: 200_000,
          queryIndex: 0,
        }),
      });

      await handleSearch(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();
      expect(updated!.status).toBe("failed");
    });

    it("fails when all strategies exhausted (queryIndex >= strategies.length)", async () => {
      const job = makeJob({
        type: "search",
        payload: JSON.stringify({
          trackId: "t1",
          playlistId: "p1",
          title: "Title",
          artist: "Artist",
          durationMs: 200_000,
          queryIndex: 10, // way past the 2 mock strategies
        }),
      });

      await handleSearch(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();
      expect(updated!.status).toBe("failed");
      expect(updated!.error).toContain("strategies exhausted");
    });
  });

  // =========================================================================
  // spotify-sync handler
  // =========================================================================
  describe("handleSpotifySync", () => {
    it("fetches playlist and creates lexicon_match child job", async () => {
      const { playlistId } = seedPlaylist("My Playlist", [
        { title: "T1", artist: "A1" },
      ]);

      const job = makeJob({
        type: "spotify_sync",
        payload: JSON.stringify({ playlistId }),
      });

      await handleSpotifySync(job, TEST_CONFIG);

      // Spotify sync should have been called
      expect(mockGetPlaylistTracks).toHaveBeenCalled();

      // Job should be completed
      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();
      expect(updated!.status).toBe("done");

      const result = JSON.parse(updated!.result!);
      expect(result.playlistName).toBe("My Playlist");

      // A lexicon_match job should have been created
      const matchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "lexicon_match"))
        .all();
      expect(matchJobs.length).toBe(1);
      expect(matchJobs[0].parentJobId).toBe(job.id);

      const matchPayload = JSON.parse(matchJobs[0].payload!);
      expect(matchPayload.playlistId).toBe(playlistId);
      expect(matchPayload.playlistName).toBe("My Playlist");
    });

    it("throws when playlist not found", async () => {
      const job = makeJob({
        type: "spotify_sync",
        payload: JSON.stringify({ playlistId: "nonexistent" }),
      });

      await expect(handleSpotifySync(job, TEST_CONFIG)).rejects.toThrow(
        "Playlist not found: nonexistent",
      );
    });

    it("skips Spotify API call when playlist has no spotifyId", async () => {
      const playlistId = crypto.randomUUID();
      const now = Date.now();
      testDb
        .insert(schema.playlists)
        .values({
          id: playlistId,
          spotifyId: null,
          name: "Local Only",
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const job = makeJob({
        type: "spotify_sync",
        payload: JSON.stringify({ playlistId }),
      });

      await handleSpotifySync(job, TEST_CONFIG);

      // Spotify API should NOT have been called
      expect(mockGetPlaylistTracks).not.toHaveBeenCalled();

      // But a lexicon_match job should still be created
      const matchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "lexicon_match"))
        .all();
      expect(matchJobs.length).toBe(1);
    });
  });

  // =========================================================================
  // orphan-rescue handler
  // =========================================================================
  describe("handleOrphanRescue", () => {
    function mockDirent(name: string, isDir: boolean, isFile: boolean) {
      return {
        name,
        isDirectory: () => isDir,
        isFile: () => isFile,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        isFIFO: () => false,
        isSocket: () => false,
        isSymbolicLink: () => false,
        path: "",
        parentPath: "",
      };
    }

    it("completes with scanned:0 when download dir has no audio files", async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdirSync).mockReturnValue([]);

      const job = makeJob({ type: "orphan_rescue" });
      await handleOrphanRescue(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      const result = JSON.parse(updated!.result!);
      expect(result.scanned).toBe(0);
      expect(result.rescued).toBe(0);
    });

    it("matches orphan against downloading record by basename", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      // Use forward slashes for basename() compatibility on macOS
      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1/music/Song A.flac",
        startedAt: Date.now(),
      });

      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdirSync).mockImplementation(((path: string) => {
        if (path === "/tmp/slskd") {
          return [mockDirent("Song A.flac", false, true)];
        }
        if (path === "/tmp/test-dl") {
          return [];
        }
        return [];
      }) as typeof readdirSync);

      mockCheckFileStable.mockResolvedValue(true);
      mockMoveToPlaylistFolder.mockReturnValue("/tmp/test-dl/TestPL/Song A.flac");

      const job = makeJob({ type: "orphan_rescue" });
      await handleOrphanRescue(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      const result = JSON.parse(updated!.result!);
      expect(result.scanned).toBe(1);
      expect(result.rescued).toBe(1);

      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("done");
      expect(dl[0].filePath).toBe("/tmp/test-dl/TestPL/Song A.flac");
    });

    it("fuzzy matches orphan against wishlisted tracks", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song B", artist: "Artist B" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        status: "wishlisted",
        startedAt: Date.now(),
      });

      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdirSync).mockImplementation(((path: string) => {
        if (path === "/tmp/slskd") {
          return [mockDirent("Artist B - Song B.flac", false, true)];
        }
        if (path === "/tmp/test-dl") {
          return [];
        }
        return [];
      }) as typeof readdirSync);

      mockFuzzyMatch.mockReturnValue([
        {
          candidate: { title: "Song B", artist: "Artist B", durationMs: 200_000 },
          score: 0.92,
          confidence: "high",
          method: "fuzzy",
        },
      ]);

      mockCheckFileStable.mockResolvedValue(true);
      mockMoveToPlaylistFolder.mockReturnValue("/tmp/test-dl/TestPL/Song B.flac");

      const job = makeJob({ type: "orphan_rescue" });
      await handleOrphanRescue(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      const result = JSON.parse(updated!.result!);
      expect(result.rescued).toBe(1);

      const dl = testDb
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.trackId, trackIds[0]))
        .get();
      expect(dl!.status).toBe("done");
    });

    it("skips files already tracked as done", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Done Song", artist: "Artist" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        status: "done",
        filePath: "/tmp/slskd/Done Song.flac",
      });

      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdirSync).mockImplementation(((path: string) => {
        if (path === "/tmp/slskd") {
          return [mockDirent("Done Song.flac", false, true)];
        }
        if (path === "/tmp/test-dl") {
          return [];
        }
        return [];
      }) as typeof readdirSync);

      const job = makeJob({ type: "orphan_rescue" });
      await handleOrphanRescue(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      const result = JSON.parse(updated!.result!);
      expect(result.scanned).toBe(1);
      expect(result.rescued).toBe(0);
      expect(result.skipped).toBe(1);
    });

    it("cleans up empty directories after rescue", async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdirSync).mockImplementation(((path: string) => {
        if (path === "/tmp/slskd") {
          return [mockDirent("Orphan.flac", false, true)];
        }
        if (path === "/tmp/test-dl") {
          return [];
        }
        return [];
      }) as typeof readdirSync);

      mockCleanupEmptyDirs.mockReturnValue(3);

      const job = makeJob({ type: "orphan_rescue" });
      await handleOrphanRescue(job, TEST_CONFIG);

      expect(mockCleanupEmptyDirs).toHaveBeenCalled();

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      const result = JSON.parse(updated!.result!);
      expect(result.dirsRemoved).toBe(3);
    });

    it("completes with correct counts", async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdirSync).mockReturnValue([]);

      const job = makeJob({ type: "orphan_rescue" });
      await handleOrphanRescue(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      const result = JSON.parse(updated!.result!);
      expect(result).toHaveProperty("scanned");
      expect(result).toHaveProperty("rescued");
      expect(result).toHaveProperty("unmatched");
      expect(result).toHaveProperty("errors");
    });
  });

  // =========================================================================
  // transfer-event handlers
  // =========================================================================
  describe("handleTransferCompleted", () => {
    const baseTransfer = {
      id: "t1",
      size: 50_000_000,
      state: "Completed",
      bytesTransferred: 50_000_000,
      bytesRemaining: 0,
      averageSpeed: 1000,
      percentComplete: 100,
      elapsedTime: 5000,
      remainingTime: 0,
      startTime: null,
      endTime: null,
      exception: null,
      direction: 0 as number,
      token: 1234,
      placeInQueue: null,
    };

    it("finds matching download, validates, moves, marks done", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: Date.now(),
      });

      mockFindDownloadedFile.mockReturnValue("/tmp/slskd/Song A.flac");
      mockCheckFileStable.mockResolvedValue(true);
      mockVerifyDownload.mockResolvedValue(passVerdict);
      mockMoveToPlaylistFolder.mockReturnValue("/tmp/test-dl/TestPL/Song A.flac");

      await handleTransferCompleted(
        { ...baseTransfer, username: "user1", filename: "@@user1\\music\\Song A.flac" },
        TEST_CONFIG,
      );

      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("done");
      expect(dl[0].filePath).toBe("/tmp/test-dl/TestPL/Song A.flac");
    });

    it("ignores non-download transfers (uploads)", async () => {
      await handleTransferCompleted(
        { ...baseTransfer, username: "user1", filename: "@@user1\\music\\Song A.flac", direction: 1 },
        TEST_CONFIG,
      );

      expect(mockFindDownloadedFile).not.toHaveBeenCalled();
    });

    it("handles no matching download gracefully", async () => {
      await handleTransferCompleted(
        { ...baseTransfer, username: "user1", filename: "@@user1\\music\\Unknown.flac" },
        TEST_CONFIG,
      );

      expect(mockFindDownloadedFile).not.toHaveBeenCalled();
      expect(mockMoveToPlaylistFolder).not.toHaveBeenCalled();
    });
  });

  describe("handleTransferFailed", () => {
    const baseFailedTransfer = {
      id: "t1",
      size: 50_000_000,
      state: "Errored",
      bytesTransferred: 0,
      bytesRemaining: 50_000_000,
      averageSpeed: 0,
      percentComplete: 0,
      elapsedTime: null,
      remainingTime: null,
      startTime: null,
      endTime: null,
      direction: 0 as number,
      token: 1234,
      placeInQueue: null,
    };

    it("marks download as failed", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: Date.now(),
      });

      await handleTransferFailed(
        { ...baseFailedTransfer, username: "user1", filename: "@@user1\\music\\Song A.flac", exception: "Connection reset" },
        TEST_CONFIG,
      );

      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("failed");
      expect(dl[0].error).toContain("Connection reset");
    });

    it("creates retry search job", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: Date.now(),
      });

      await handleTransferFailed(
        { ...baseFailedTransfer, username: "user1", filename: "@@user1\\music\\Song A.flac", exception: "Timeout" },
        TEST_CONFIG,
      );

      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();

      expect(searchJobs.length).toBe(1);
      const payload = JSON.parse(searchJobs[0].payload!);
      expect(payload.trackId).toBe(trackIds[0]);
      expect(payload.playlistId).toBe(playlistId);
    });

    it("rotates to the next stored candidate instead of re-searching", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: Date.now(),
        candidates: JSON.stringify([
          { filename: "@@user1\\music\\Song A.flac", size: 1000, username: "user1" },
          { filename: "@@user2\\music\\Song A.flac", size: 1200, username: "user2" },
        ]),
      });

      await handleTransferFailed(
        { ...baseFailedTransfer, username: "user1", filename: "@@user1\\music\\Song A.flac", exception: "Connection reset" },
        TEST_CONFIG,
      );

      const downloadJobs = testDb
        .select().from(schema.jobs)
        .where(eq(schema.jobs.type, "download")).all();
      expect(downloadJobs.length).toBe(1);
      expect(JSON.parse(downloadJobs[0].payload!).file.username).toBe("user2");

      const searchJobs = testDb
        .select().from(schema.jobs)
        .where(eq(schema.jobs.type, "search")).all();
      expect(searchJobs.length).toBe(0);
    });

    it("records a cooldown rejection so the retry search skips the failed file", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        slskdUsername: "user1",
        slskdFilename: "@@user1\\music\\Song A.flac",
        startedAt: Date.now(),
      });

      await handleTransferFailed(
        { ...baseFailedTransfer, username: "user1", filename: "@@user1\\music\\Song A.flac", exception: "Connection reset" },
        TEST_CONFIG,
      );

      const rejectionRows = testDb.select().from(schema.rejections).all();
      expect(rejectionRows.length).toBe(1);
      expect(rejectionRows[0].trackId).toBe(trackIds[0]);
      expect(rejectionRows[0].context).toBe("source_acquisition");
      expect(rejectionRows[0].fileKey).toBe("user1:@@user1\\music\\Song A.flac");
      expect(rejectionRows[0].reason).toContain("Connection reset");
      // Cooldown, not permanent — expiry set in the future
      expect(rejectionRows[0].expiresAt).toBeGreaterThan(Date.now());
    });
  });

  // =========================================================================
  // validate handler
  // =========================================================================
  describe("handleValidate", () => {
    it("returns success for valid file", async () => {
      mockVerifyDownload.mockResolvedValue(passVerdict);

      const job = makeJob({
        type: "validate",
        payload: JSON.stringify({
          trackId: "t1",
          filePath: "/tmp/slskd/Song.flac",
          title: "Song",
          artist: "Artist",
          durationMs: 200_000,
        }),
      });

      await handleValidate(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      const result = JSON.parse(updated!.result!);
      expect(result.valid).toBe(true);
      expect(result.trackId).toBe("t1");
    });

    it("returns failure for corrupt file (validation fails)", async () => {
      mockVerifyDownload.mockResolvedValue(failVerdict);

      const job = makeJob({
        type: "validate",
        payload: JSON.stringify({
          trackId: "t1",
          filePath: "/tmp/slskd/Corrupt.flac",
          title: "Song",
          artist: "Artist",
          durationMs: 200_000,
        }),
      });

      await expect(handleValidate(job, TEST_CONFIG)).rejects.toThrow(
        "File failed metadata validation",
      );
    });

    it("returns failure for wrong track (validation fails)", async () => {
      mockVerifyDownload.mockResolvedValue(failVerdict);

      const job = makeJob({
        type: "validate",
        payload: JSON.stringify({
          trackId: "t1",
          filePath: "/tmp/slskd/WrongTrack.flac",
          title: "Expected Song",
          artist: "Expected Artist",
          durationMs: 200_000,
        }),
      });

      await expect(handleValidate(job, TEST_CONFIG)).rejects.toThrow(
        "File failed metadata validation",
      );
    });

    it("passes file info to verifyDownload when provided", async () => {
      mockVerifyDownload.mockResolvedValue(passVerdict);

      const job = makeJob({
        type: "validate",
        payload: JSON.stringify({
          trackId: "t1",
          filePath: "/tmp/slskd/Song.flac",
          title: "Song",
          artist: "Artist",
          file: {
            filename: "@@user1\\music\\Song.flac",
            username: "user1",
            size: 50_000_000,
          },
        }),
      });

      await handleValidate(job, TEST_CONFIG);

      expect(mockVerifyDownload).toHaveBeenCalledWith(
        "/tmp/slskd/Song.flac",
        expect.objectContaining({ title: "Song", artist: "Artist" }),
        "t1",
        expect.objectContaining({ filename: "@@user1\\music\\Song.flac", username: "user1" }),
      );
    });
  });

  // =========================================================================
  // wishlist-run handler
  // =========================================================================
  describe("handleWishlistRun", () => {
    it("skips creating search job if one already exists for that track (dedup)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        status: "wishlisted",
        wishlistRetries: 0,
        nextRetryAt: Date.now() - 10_000,
      });

      makeJob({
        type: "search",
        status: "queued",
        payload: JSON.stringify({ trackId: trackIds[0] }),
      });

      const job = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(job, TEST_CONFIG);

      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();

      expect(searchJobs.length).toBe(1);
    });

    it("gives up after max retries", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        status: "wishlisted",
        wishlistRetries: 5,
        nextRetryAt: Date.now() - 10_000,
      });

      const job = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(job, TEST_CONFIG);

      const dl = testDb.select().from(schema.downloads).all();
      expect(dl[0].status).toBe("failed");
      expect(dl[0].error).toContain("Gave up");

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();
      const result = JSON.parse(updated!.result!);
      expect(result.givenUp).toBe(1);
      expect(result.searchesCreated).toBe(0);
    });

    it("creates search job for wishlisted download ready for retry", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);

      seedDownload({
        trackId: trackIds[0],
        playlistId,
        status: "wishlisted",
        wishlistRetries: 1,
        nextRetryAt: Date.now() - 10_000,
      });

      const job = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(job, TEST_CONFIG);

      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();

      expect(searchJobs.length).toBe(1);
      const payload = JSON.parse(searchJobs[0].payload!);
      expect(payload.trackId).toBe(trackIds[0]);
      expect(payload.title).toBe("Song A");

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();
      const result = JSON.parse(updated!.result!);
      expect(result.searchesCreated).toBe(1);
    });
  });

  // =========================================================================
  // library-verify handler (bg57)
  // =========================================================================
  describe("handleLibraryVerify", () => {
    function seedDoneDownload(trackId: string, playlistId: string, overrides: Partial<schema.NewDownload> = {}) {
      return seedDownload({
        trackId,
        playlistId,
        status: "done",
        filePath: `/tmp/lexicon/TestPL/${trackId}.flac`,
        slskdUsername: "user1",
        slskdFilename: `@@user1\\music\\${trackId}.flac`,
        completedAt: Date.now(),
        ...overrides,
      });
    }

    it("completes with zero counts when nothing to verify", async () => {
      const job = makeJob({ type: "library_verify" });
      await handleLibraryVerify(job, TEST_CONFIG);

      const updated = testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get();
      expect(updated!.status).toBe("done");
      expect(JSON.parse(updated!.result!).scanned).toBe(0);
    });

    it("passed verdicts persist on the row and create no review match", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      const dlId = seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      mockVerifyDownload.mockResolvedValue(passVerdict);

      const job = makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) });
      await handleLibraryVerify(job, TEST_CONFIG);

      const dl = testDb.select().from(schema.downloads).where(eq(schema.downloads.id, dlId)).get();
      expect(dl!.verifyStatus).toBe("passed");
      expect(dl!.verifyScore).toBe(0.9);
      expect(testDb.select().from(schema.matches).all()).toHaveLength(0);

      // recordRejection must be disabled for verify runs
      expect(mockVerifyDownload).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        trackIds[0],
        expect.any(Object),
        { recordRejection: false },
      );
    });

    it("failed verdicts create a pending spotify->soulseek review match", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      const dlId = seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      mockVerifyDownload.mockResolvedValue({
        ...failVerdict,
        detail: { ...failVerdict.detail, winner: { title: "Wrong Song", artist: "Wrong Artist" } },
      });

      const job = makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) });
      await handleLibraryVerify(job, TEST_CONFIG);

      const dl = testDb.select().from(schema.downloads).where(eq(schema.downloads.id, dlId)).get();
      expect(dl!.verifyStatus).toBe("failed");
      // Status stays done — the file is still placed; only review can change that
      expect(dl!.status).toBe("done");

      const matches = testDb.select().from(schema.matches).all();
      expect(matches).toHaveLength(1);
      expect(matches[0].sourceType).toBe("spotify");
      expect(matches[0].sourceId).toBe(trackIds[0]);
      expect(matches[0].targetType).toBe("soulseek");
      expect(matches[0].targetId).toBe(dlId);
      expect(matches[0].status).toBe("pending");
      expect(matches[0].method).toBe("placed");
      const meta = JSON.parse(matches[0].targetMeta!);
      expect(meta.title).toBe("Wrong Song");
      expect(meta.filePath).toContain("/tmp/lexicon/TestPL/");
    });

    it("missing files get a failed verdict but no review match, and verifyDownload is not called", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      const dlId = seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(false);

      const job = makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) });
      await handleLibraryVerify(job, TEST_CONFIG);

      const dl = testDb.select().from(schema.downloads).where(eq(schema.downloads.id, dlId)).get();
      expect(dl!.verifyStatus).toBe("failed");
      expect(JSON.parse(dl!.verifyDetail!).reason).toContain("missing");
      expect(testDb.select().from(schema.matches).all()).toHaveLength(0);
      expect(mockVerifyDownload).not.toHaveBeenCalled();

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.missing).toBe(1);
    });

    it("scope 'unverified' skips rows that already carry a verdict", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
        { title: "Song B", artist: "Artist B" },
      ]);
      seedDoneDownload(trackIds[0], playlistId, { verifyStatus: "passed", verifiedAt: Date.now() });
      seedDoneDownload(trackIds[1], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      mockVerifyDownload.mockResolvedValue(passVerdict);

      const job = makeJob({ type: "library_verify" }); // default scope: unverified
      await handleLibraryVerify(job, TEST_CONFIG);

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.scanned).toBe(1);
      expect(mockVerifyDownload).toHaveBeenCalledTimes(1);
    });

    it("NEVER touches files — no delete, no move (the data-loss scenario)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      mockVerifyDownload.mockResolvedValue(failVerdict);

      const job = makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) });
      await handleLibraryVerify(job, TEST_CONFIG);

      const fs = await import("node:fs");
      expect(vi.mocked(fs.unlinkSync)).not.toHaveBeenCalled();
      expect(vi.mocked(fs.renameSync)).not.toHaveBeenCalled();
      expect(vi.mocked(fs.copyFileSync)).not.toHaveBeenCalled();
      expect(mockMoveToPlaylistFolder).not.toHaveBeenCalled();
    });

    it("fingerprint confirmation upgrades a failed string verdict to passed (no review row)", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      const dlId = seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      mockVerifyDownload.mockResolvedValue(failVerdict);
      mockFingerprintVerify.mockResolvedValue({
        status: "confirmed",
        via: "isrc",
        recording: { id: "mbid-1", title: "Song A", artist: "Artist A" },
      });

      const cfg = {
        ...TEST_CONFIG,
        verification: { enabled: true, acoustidApiKey: "key", fpcalcPath: "fpcalc" },
      };
      const job = makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) });
      await handleLibraryVerify(job, cfg);

      const dl = testDb.select().from(schema.downloads).where(eq(schema.downloads.id, dlId)).get();
      expect(dl!.verifyStatus).toBe("passed");
      expect(dl!.verifyMethod).toBe("fingerprint");
      expect(testDb.select().from(schema.matches).all()).toHaveLength(0);
    });

    it("fingerprint contradiction forces failed and routes to review", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      const dlId = seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      // String verdict was merely suspect — audio proves it wrong
      mockVerifyDownload.mockResolvedValue({
        ...passVerdict,
        status: "suspect",
        detail: { ...passVerdict.detail, reason: "slim margin" },
      });
      mockFingerprintVerify.mockResolvedValue({
        status: "contradicted",
        recording: { id: "mbid-x", title: "Other Song", artist: "Other Artist" },
        detail: 'Audio identifies as "Other Artist - Other Song" (similarity 0.10)',
      });

      const cfg = {
        ...TEST_CONFIG,
        verification: { enabled: true, acoustidApiKey: "key", fpcalcPath: "fpcalc" },
      };
      await handleLibraryVerify(
        makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) }),
        cfg,
      );

      const dl = testDb.select().from(schema.downloads).where(eq(schema.downloads.id, dlId)).get();
      expect(dl!.verifyStatus).toBe("failed");
      expect(dl!.verifyMethod).toBe("fingerprint");
      expect(JSON.parse(dl!.verifyDetail!).reason).toContain("Other Artist");
      expect(testDb.select().from(schema.matches).all()).toHaveLength(1);
    });

    it("stores the fingerprint outcome in the review match meta for the audio badge", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      mockVerifyDownload.mockResolvedValue({
        ...passVerdict,
        status: "suspect",
        detail: { ...passVerdict.detail, reason: "slim margin" },
      });
      mockFingerprintVerify.mockResolvedValue({
        status: "inconclusive",
        detail: "No confident AcoustID identification",
      });

      const cfg = {
        ...TEST_CONFIG,
        verification: { enabled: true, acoustidApiKey: "key", fpcalcPath: "fpcalc" },
      };
      await handleLibraryVerify(
        makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) }),
        cfg,
      );

      const meta = JSON.parse(testDb.select().from(schema.matches).all()[0].targetMeta!);
      expect(meta.fingerprint).toEqual({
        status: "inconclusive",
        recording: undefined,
        detail: "No confident AcoustID identification",
      });
    });

    it("does not store 'unavailable' fingerprint outcomes in review meta", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      mockVerifyDownload.mockResolvedValue(failVerdict);
      mockFingerprintVerify.mockResolvedValue({
        status: "unavailable",
        detail: "fpcalc unavailable or file unreadable",
      });

      const cfg = {
        ...TEST_CONFIG,
        verification: { enabled: true, acoustidApiKey: "key", fpcalcPath: "fpcalc" },
      };
      await handleLibraryVerify(
        makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) }),
        cfg,
      );

      const meta = JSON.parse(testDb.select().from(schema.matches).all()[0].targetMeta!);
      expect(meta.fingerprint).toBeUndefined();
    });

    it("re-running upserts the existing review match instead of duplicating", async () => {
      const { trackIds, playlistId } = seedPlaylist("TestPL", [
        { title: "Song A", artist: "Artist A" },
      ]);
      seedDoneDownload(trackIds[0], playlistId);
      vi.mocked(existsSync).mockReturnValue(true);
      mockVerifyDownload.mockResolvedValue(failVerdict);

      await handleLibraryVerify(makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) }), TEST_CONFIG);
      await handleLibraryVerify(makeJob({ type: "library_verify", payload: JSON.stringify({ scope: "all" }) }), TEST_CONFIG);

      expect(testDb.select().from(schema.matches).all()).toHaveLength(1);
    });
  });
});
