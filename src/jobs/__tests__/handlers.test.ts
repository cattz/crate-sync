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

// Mock external services
vi.mock("../../services/spotify-service.js", () => ({
  SpotifyService: vi.fn().mockImplementation(() => ({
    syncPlaylistTracks: vi.fn().mockResolvedValue({ added: 0, updated: 0 }),
  })),
}));

vi.mock("../../services/lexicon-service.js", () => ({
  LexiconService: vi.fn().mockImplementation(function () {
    return {
      getTracks: vi.fn().mockResolvedValue([]),
      getTags: vi.fn().mockResolvedValue({ categories: [], tags: [] }),
      ensureTagCategory: vi.fn().mockResolvedValue({ id: "cat1", name: "Playlist" }),
      ensureTag: vi.fn().mockResolvedValue({ id: "tag1", name: "Test" }),
      setTrackCategoryTags: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock("../../services/soulseek-service.js", () => ({
  SoulseekService: vi.fn().mockImplementation(function () {
    return {
      rateLimitedSearch: vi.fn().mockResolvedValue([]),
      startSearchBatch: vi.fn().mockResolvedValue(new Map()),
      waitForSearchBatch: vi.fn().mockResolvedValue(new Map()),
      cancelDownload: vi.fn().mockResolvedValue(undefined),
      getTransfer: vi.fn().mockResolvedValue(null),
    };
  }),
}));

const mockFindDownloadedFile = vi.fn();
const mockCheckFileStable = vi.fn();
const mockVerifyDownload = vi.fn();
const mockMoveToPlaylistFolder = vi.fn();
const mockRecordRejection = vi.fn().mockResolvedValue(undefined);

vi.mock("../../services/download-service.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../services/download-service.js")>();
  return {
    ...actual,
    DownloadService: {
      fromDb: vi.fn(() => ({
        findDownloadedFile: mockFindDownloadedFile,
        checkFileStable: mockCheckFileStable,
        verifyDownload: mockVerifyDownload,
        moveToPlaylistFolder: mockMoveToPlaylistFolder,
        recordRejection: mockRecordRejection,
      })),
    },
  };
});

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
  statSync: vi.fn().mockReturnValue({ mtimeMs: 0 }),
}));

import { existsSync, readdirSync } from "node:fs";
import { handleLexiconMatch } from "../handlers/lexicon-match.js";
import { handleWishlistRun } from "../handlers/wishlist-run.js";
import { handleLexiconTag } from "../handlers/lexicon-tag.js";
import { handleDownloadScan } from "../handlers/download-scan.js";

const TEST_CONFIG: Config = {
  spotify: { clientId: "", clientSecret: "", redirectUri: "" },
  lexicon: { url: "http://localhost:48624", downloadRoot: "/tmp/test-dl", tagCategory: "Playlist" },
  soulseek: { slskdUrl: "http://localhost:5030", slskdApiKey: "test", searchDelayMs: 0, downloadDir: "/tmp/slskd" },
  matching: { autoAcceptThreshold: 0.9, reviewThreshold: 0.7 },
  download: { formats: ["flac", "mp3"], minBitrate: 320, concurrency: 2 },
  jobRunner: { pollIntervalMs: 1000 },
};

function freshDb() {
  sqlite = new Database(":memory:");
  sqlite.pragma("journal_mode = WAL");
  testDb = drizzle(sqlite, { schema });
  migrate(testDb, { migrationsFolder });
}

function seedPlaylist(name: string, trackData: Array<{ title: string; artist: string; durationMs?: number }>) {
  const playlistId = crypto.randomUUID();
  const now = Date.now();

  testDb.insert(schema.playlists).values({
    id: playlistId,
    spotifyId: `sp-${playlistId.slice(0, 8)}`,
    name,
    createdAt: now,
    updatedAt: now,
  }).run();

  const trackIds: string[] = [];
  for (let i = 0; i < trackData.length; i++) {
    const t = trackData[i];
    const trackId = crypto.randomUUID();
    trackIds.push(trackId);

    testDb.insert(schema.tracks).values({
      id: trackId,
      spotifyId: `sp-track-${trackId.slice(0, 8)}`,
      title: t.title,
      artist: t.artist,
      durationMs: t.durationMs ?? 200_000,
      createdAt: now,
      updatedAt: now,
    }).run();

    testDb.insert(schema.playlistTracks).values({
      id: crypto.randomUUID(),
      playlistId,
      trackId,
      position: i,
      addedAt: now,
    }).run();
  }

  return { playlistId, trackIds };
}

function makeJob(overrides: Partial<schema.NewJob> & { type: schema.JobType }): schema.Job {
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

describe("Job Handlers", () => {
  beforeEach(() => {
    freshDb();
    vi.clearAllMocks();
  });

  afterEach(() => {
    sqlite.close();
  });

  describe("handleLexiconMatch", () => {
    it("creates search jobs for unmatched tracks", async () => {
      const { playlistId } = seedPlaylist("Test Playlist", [
        { title: "Song A", artist: "Artist A" },
        { title: "Song B", artist: "Artist B" },
      ]);

      const job = makeJob({
        type: "lexicon_match",
        payload: JSON.stringify({ playlistId }),
      });

      await handleLexiconMatch(job, TEST_CONFIG);

      // Should have created search jobs for tracks not found in Lexicon (which is empty)
      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();

      expect(searchJobs.length).toBe(2);
      expect(searchJobs[0].parentJobId).toBe(job.id);

      // Original job should be completed
      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      const result = JSON.parse(updated!.result!);
      expect(result.notFound).toBe(2);
    });

    it("does not create search jobs for matched tracks", async () => {
      const { playlistId, trackIds } = seedPlaylist("Test", [
        { title: "Already Matched", artist: "Known" },
      ]);

      // Pre-insert a confirmed match
      testDb.insert(schema.matches).values({
        id: crypto.randomUUID(),
        sourceType: "spotify",
        sourceId: trackIds[0],
        targetType: "lexicon",
        targetId: "lex-123",
        score: 0.95,
        confidence: "high",
        method: "fuzzy",
        status: "confirmed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).run();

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

      expect(searchJobs.length).toBe(0);

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!,
      );
      expect(result.confirmed).toBe(1);
      expect(result.notFound).toBe(0);
    });
  });

  describe("handleWishlistRun", () => {
    /** Storage mounted, files gone: only paths without an extension exist. */
    function mountStorage() {
      vi.mocked(existsSync).mockImplementation((p) => !/\.\w+$/.test(String(p)));
      vi.mocked(readdirSync).mockReturnValue(["PL"] as never);
    }
    afterEach(() => {
      vi.mocked(existsSync).mockReset().mockReturnValue(false);
      vi.mocked(readdirSync).mockReset().mockReturnValue([]);
    });

    it("re-queues all failed search/download jobs", async () => {
      const failedSearch = makeJob({
        type: "search",
        status: "failed" as any,
        attempt: 1,
        maxAttempts: 3,
        payload: JSON.stringify({ trackId: "t1" }),
      });

      testDb.update(schema.jobs)
        .set({ status: "failed", completedAt: Date.now() - 1000 })
        .where(eq(schema.jobs.id, failedSearch.id))
        .run();

      const failedDownload = makeJob({
        type: "download",
        status: "failed" as any,
        attempt: 2,
        maxAttempts: 3,
        payload: JSON.stringify({ trackId: "t2" }),
      });

      testDb.update(schema.jobs)
        .set({ status: "failed", completedAt: Date.now() - 1000 })
        .where(eq(schema.jobs.id, failedDownload.id))
        .run();

      const wishlistJob = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(wishlistJob, TEST_CONFIG);

      // Both failed jobs should be re-queued
      const updatedSearch = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, failedSearch.id))
        .get();
      expect(updatedSearch!.status).toBe("queued");
      expect(updatedSearch!.error).toBeNull();

      const updatedDownload = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, failedDownload.id))
        .get();
      expect(updatedDownload!.status).toBe("queued");

      // Wishlist job itself should be completed
      const wishlistResult = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, wishlistJob.id)).get()!.result!,
      );
      expect(wishlistResult.failedRequeued).toBe(2);
    });

    // rt1u: a miss adds the track to the wishlist and then fails its job.
    // Re-queueing that job searched the track every hour forever, bypassing
    // the wishlist's own retry, and piled up wishlisted rows.
    function failedSearch(trackId: string, error: string) {
      const job = makeJob({ type: "search", payload: JSON.stringify({ trackId, playlistId: null }) });
      testDb.update(schema.jobs)
        .set({ status: "failed", error, attempt: 1, completedAt: Date.now() - 1000 })
        .where(eq(schema.jobs.id, job.id))
        .run();
      return job.id;
    }
    const statusOf = (id: string) =>
      testDb.select().from(schema.jobs).where(eq(schema.jobs.id, id)).get()!.status;

    it("leaves a search whose miss went to the wishlist failed (rt1u)", async () => {
      const id = failedSearch(
        "t1",
        "No viable results: soulseek: no viable candidates. Added to wishlist.",
      );

      const wishlistJob = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(wishlistJob, TEST_CONFIG);

      expect(statusOf(id)).toBe("failed");
      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, wishlistJob.id)).get()!.result!,
      );
      expect(result.failedRequeued).toBe(0);
    });

    it("still re-queues a search that failed because slskd was offline (rt1u)", async () => {
      const id = failedSearch("t1", "slskd not connected to Soulseek network (timed out after 60s)");

      await handleWishlistRun(makeJob({ type: "wishlist_run" }), TEST_CONFIG);

      expect(statusOf(id)).toBe("queued");
    });

    it("does not re-queue a failed search when its track already has one queued (rt1u)", async () => {
      const first = failedSearch("t1", "slskd not connected to Soulseek network (timed out after 60s)");
      const second = failedSearch("t1", "slskd not connected to Soulseek network (timed out after 60s)");

      await handleWishlistRun(makeJob({ type: "wishlist_run" }), TEST_CONFIG);

      expect([statusOf(first), statusOf(second)].sort()).toEqual(["failed", "queued"]);
    });

    it("completes with requeued: 0 when no eligible jobs", async () => {
      const wishlistJob = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(wishlistJob, TEST_CONFIG);

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, wishlistJob.id)).get()!.result!,
      );
      expect(result.wishlistProcessed).toBe(0);
      expect(result.failedRequeued).toBe(0);
    });

    it("also runs the library-wide reconcile sweep for done downloads with a dead match (bg68)", async () => {
      mountStorage();
      const { playlistId, trackIds } = seedPlaylist("Test PL", [
        { title: "Real Song", artist: "Real Artist" },
      ]);
      const downloadId = crypto.randomUUID();
      testDb
        .insert(schema.downloads)
        .values({
          id: downloadId,
          trackId: trackIds[0],
          playlistId,
          status: "done",
          origin: "not_found",
          filePath: "/gone/file.flac",
          completedAt: Date.now(),
          createdAt: Date.now(),
        })
        .run();

      const wishlistJob = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(wishlistJob, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.id, downloadId))
        .get();
      expect(updated!.status).toBe("wishlisted");

      const result = JSON.parse(
        testDb.select().from(schema.jobs).where(eq(schema.jobs.id, wishlistJob.id)).get()!.result!,
      );
      expect(result.reconcileRequeued).toBe(1);
      expect(result.reconcileHeld).toEqual([]);
    });

    async function runWithLost(n: number) {
      const { playlistId, trackIds } = seedPlaylist(
        "Big PL",
        Array.from({ length: n }, (_, i) => ({ title: `Song ${i}`, artist: "Artist" })),
      );
      for (const trackId of trackIds) {
        testDb
          .insert(schema.downloads)
          .values({ trackId, playlistId, status: "done", filePath: `/tmp/test-dl/Big PL/${trackId}.flac` })
          .run();
      }
      const job = makeJob({ type: "wishlist_run" });
      await handleWishlistRun(job, TEST_CONFIG);
      const result = JSON.parse(testDb.select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).get()!.result!);
      const statuses = new Set(testDb.select().from(schema.downloads).all().map((d) => d.status));
      return { result, statuses: [...statuses] };
    }

    it("holds a mass re-queue and reports it in the job result (bg91)", async () => {
      mountStorage();
      const { result, statuses } = await runWithLost(26);
      expect(result.reconcileRequeued).toBe(0);
      expect(result.reconcileHeld).toMatchObject([{ playlistName: "Big PL", overCap: 26 }]);
      expect(statuses).toEqual(["done"]);

      // The next hourly run neither leaks nor searches the held rows
      await handleWishlistRun(makeJob({ type: "wishlist_run" }), TEST_CONFIG);
      expect(testDb.select().from(schema.jobs).where(eq(schema.jobs.type, "search")).all()).toEqual([]);
    });

    it("holds everything when the download root is unmounted (bg91)", async () => {
      const { result, statuses } = await runWithLost(1);
      expect(result.reconcileHeld).toMatchObject([{ storageUnavailable: 1 }]);
      expect(statuses).toEqual(["done"]);
    });
  });

  describe("handleLexiconTag", () => {
    it("completes with tagged: 0 when no confirmed matches", async () => {
      const { playlistId } = seedPlaylist("Empty", [
        { title: "Unmatched", artist: "Nobody" },
      ]);

      const job = makeJob({
        type: "lexicon_tag",
        payload: JSON.stringify({ playlistId }),
      });

      await handleLexiconTag(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      expect(JSON.parse(updated!.result!).tagged).toBe(0);
    });

    it("tags confirmed matches under configured category", async () => {
      const { playlistId, trackIds } = seedPlaylist("TagTest", [
        { title: "Matched Song", artist: "Known Artist" },
      ]);

      // Pre-insert a confirmed match
      testDb.insert(schema.matches).values({
        id: crypto.randomUUID(),
        sourceType: "spotify",
        sourceId: trackIds[0],
        targetType: "lexicon",
        targetId: "lex-456",
        score: 0.95,
        confidence: "high",
        method: "fuzzy",
        status: "confirmed",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }).run();

      const job = makeJob({
        type: "lexicon_tag",
        payload: JSON.stringify({ playlistId }),
      });

      await handleLexiconTag(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.id, job.id))
        .get();

      expect(updated!.status).toBe("done");
      expect(JSON.parse(updated!.result!).tagged).toBe(1);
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

  describe("handleDownloadScan (bg64)", () => {
    beforeEach(() => {
      mockFindDownloadedFile.mockReset();
      mockCheckFileStable.mockReset();
      mockVerifyDownload.mockReset();
      mockMoveToPlaylistFolder.mockReset();
      mockRecordRejection.mockReset().mockResolvedValue(undefined);
    });

    function seedDownloadingRow(playlistId: string, trackId: string, startedAt?: number) {
      const id = crypto.randomUUID();
      const now = Date.now();
      testDb
        .insert(schema.downloads)
        .values({
          id,
          trackId,
          playlistId,
          status: "downloading",
          origin: "not_found",
          sourceId: "soulseek",
          sourceKey: "user1:file.flac",
          sourceMeta: JSON.stringify({ username: "user1", filename: "file.flac" }),
          startedAt: startedAt ?? now,
          createdAt: now,
        })
        .run();
      return id;
    }

    it("fails the row and rotates to a new search instead of looping forever on a found-but-invalid file", async () => {
      const { playlistId, trackIds } = seedPlaylist("Test PL", [
        { title: "Real Song", artist: "Real Artist" },
      ]);
      const downloadId = seedDownloadingRow(playlistId, trackIds[0]);

      mockFindDownloadedFile.mockReturnValue("/tmp/slskd/file.flac");
      mockCheckFileStable.mockResolvedValue(true);
      mockVerifyDownload.mockResolvedValue({
        valid: false,
        status: "failed",
        score: 0.2,
        method: "tags",
        detail: {
          strictness: "moderate",
          threshold: 0.5,
          margin: null,
          winner: null,
          tags: null,
          reason: "Wrong artist",
        },
      });

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.id, downloadId))
        .get();
      expect(updated!.status).toBe("failed");
      expect(updated!.error).toBe("Wrong artist");
      expect(updated!.verifyStatus).toBe("failed");

      // Rotated to a fresh search job (no stored candidates to try next)
      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();
      expect(searchJobs).toHaveLength(1);
      expect(JSON.parse(searchJobs[0].payload!).trackId).toBe(trackIds[0]);

      // Row no longer picked up by the next scan — the loop actually ends
      const stillDownloading = testDb
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.status, "downloading"))
        .all();
      expect(stillDownloading).toHaveLength(0);
    });

    it("moves the file and marks the row done when validation passes", async () => {
      const { playlistId, trackIds } = seedPlaylist("Test PL", [
        { title: "Real Song", artist: "Real Artist" },
      ]);
      const downloadId = seedDownloadingRow(playlistId, trackIds[0]);

      mockFindDownloadedFile.mockReturnValue("/tmp/slskd/file.flac");
      mockCheckFileStable.mockResolvedValue(true);
      mockVerifyDownload.mockResolvedValue({
        valid: true,
        status: "passed",
        score: 0.95,
        method: "tags",
        detail: { strictness: "moderate", threshold: 0.5, margin: 0.3, winner: "tags", tags: null },
      });
      mockMoveToPlaylistFolder.mockReturnValue("/final/path/file.flac");

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.id, downloadId))
        .get();
      expect(updated!.status).toBe("done");
      expect(updated!.filePath).toBe("/final/path/file.flac");
    });

    it("keeps waiting on a recently-started file that is still being written", async () => {
      const { playlistId, trackIds } = seedPlaylist("Test PL", [
        { title: "Real Song", artist: "Real Artist" },
      ]);
      const downloadId = seedDownloadingRow(playlistId, trackIds[0]);

      mockFindDownloadedFile.mockReturnValue("/tmp/slskd/file.flac");
      mockCheckFileStable.mockResolvedValue(false);

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, TEST_CONFIG);

      const updated = testDb
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.id, downloadId))
        .get();
      expect(updated!.status).toBe("downloading");
      expect(mockVerifyDownload).not.toHaveBeenCalled();
    });

    it("gives up and rotates when a found file never stabilizes past the timeout (bg64 addendum)", async () => {
      const { playlistId, trackIds } = seedPlaylist("Test PL", [
        { title: "Real Song", artist: "Real Artist" },
      ]);
      // Started well before a short test timeout — never-stabilizing case
      const downloadId = seedDownloadingRow(playlistId, trackIds[0], Date.now() - 10_000);

      mockFindDownloadedFile.mockReturnValue("/tmp/slskd/file.flac");
      mockCheckFileStable.mockResolvedValue(false);

      const shortTimeoutConfig: Config = {
        ...TEST_CONFIG,
        soulseek: { ...TEST_CONFIG.soulseek, downloadTimeoutMs: 1000, remoteQueueTimeoutMs: 500 },
      };

      const job = makeJob({ type: "download_scan" });
      await handleDownloadScan(job, shortTimeoutConfig);

      const updated = testDb
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.id, downloadId))
        .get();
      expect(updated!.status).toBe("failed");
      expect(updated!.error).toMatch(/never stabilized/);

      // Rotated to a fresh search job — doesn't just sit there re-logging forever
      const searchJobs = testDb
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.type, "search"))
        .all();
      expect(searchJobs).toHaveLength(1);
    });
  });
});
