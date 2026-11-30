import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TrackInfo } from "../../types/common.js";
import type { SlskdFile } from "../../types/soulseek.js";
import type {
  SoulseekConfig,
  DownloadConfig,
  LexiconConfig,
} from "../../config.js";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockSoulseekInstance = {
  rateLimitedSearch: vi.fn().mockResolvedValue([]),
  startSearch: vi.fn().mockResolvedValue("mock-id"),
  download: vi.fn().mockResolvedValue(undefined),
  waitForDownload: vi.fn().mockResolvedValue({
    id: "t1",
    username: "user1",
    filename: "file.flac",
    state: "Completed",
    bytesTransferred: 1000,
    size: 1000,
    percentComplete: 100,
  }),
};

vi.mock("../soulseek-service.js", () => ({
  SoulseekService: vi.fn().mockImplementation(function () {
    return mockSoulseekInstance;
  }),
}));

vi.mock("music-metadata", () => ({
  parseFile: vi.fn().mockResolvedValue({
    common: { title: "", artist: "", album: "" },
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

vi.mock("../../utils/shutdown.js", () => ({
  isShutdownRequested: vi.fn().mockReturnValue(false),
}));

// Mock the DB client module (so we never actually open a DB)
vi.mock("../../db/client.js", () => ({
  getDb: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Imports (must come after vi.mock calls)
// ---------------------------------------------------------------------------

import { DownloadService, verdictColumns, SUSPECT_MARGIN } from "../download-service.js";
import { SoulseekService } from "../soulseek-service.js";
import { parseFile } from "music-metadata";
import {
  mkdirSync,
  renameSync,
  existsSync,
  copyFileSync,
  unlinkSync,
  readdirSync,
  statSync,
} from "node:fs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const soulseekConfig: SoulseekConfig = {
  slskdUrl: "http://localhost:5030",
  slskdApiKey: "test-key",
  searchDelayMs: 0,
  searchConcurrency: 2,
  downloadDir: "/tmp/slskd-downloads",
  downloadTimeoutMs: 1_800_000,
  remoteQueueTimeoutMs: 300_000,
  fileScanIntervalMs: 15_000,
};

const downloadConfig: DownloadConfig = {
  formats: ["flac", "mp3"],
  minBitrate: 320,
  concurrency: 2,
  validationStrictness: "moderate",
};

const lexiconConfig: LexiconConfig = {
  url: "http://localhost:48624",
  downloadRoot: "/tmp/test-downloads",
  tagCategory: { name: "Spotify Playlists", color: "#1DB954" },
};

/** Create a mock Database that returns empty rejections by default. */
function mockDb(rejectionFileKeys: string[] = []) {
  const rows = rejectionFileKeys.map((fk) => ({ fileKey: fk }));
  const insertValues: any[] = [];
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          all: vi.fn().mockReturnValue(rows),
          get: vi.fn().mockImplementation(() => {
            // Return the last inserted rejection (simulates reading back what was just written)
            const last = insertValues[insertValues.length - 1];
            if (last) return { reason: last.reason ?? last.fileKey };
            return rows[0] ?? undefined;
          }),
        }),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((v: any) => {
        insertValues.push(v);
        return {
          onConflictDoUpdate: vi.fn().mockReturnValue({
            run: vi.fn(),
          }),
        };
      }),
    }),
    // Expose for assertions
    _insertValues: insertValues,
  } as any;
}

function makeFile(overrides: Partial<SlskdFile> = {}): SlskdFile {
  return {
    filename: "@@user1\\music\\Artist\\Album\\01 - Test Title.flac",
    size: 50_000_000,
    bitRate: 1411,
    sampleRate: 44100,
    bitDepth: 16,
    length: 240,
    username: "user1",
    code: "1",
    ...overrides,
  };
}

function makeService(db?: any, overrides?: Partial<DownloadConfig>): DownloadService {
  return DownloadService.fromDb(
    db ?? mockDb(),
    soulseekConfig,
    { ...downloadConfig, ...overrides },
    lexiconConfig,
  );
}

function getSoulseekMock() {
  return mockSoulseekInstance;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("DownloadService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // -----------------------------------------------------------------------
  // rankResults
  // -----------------------------------------------------------------------
  describe("rankResults", () => {
    it("returns ranked results sorted by score", () => {
      const db = mockDb();
      const service = makeService(db);

      const goodMatch = makeFile({
        filename: "@@user1\\music\\Test Artist\\Album\\01 - Test Title.flac",
      });
      const weakMatch = makeFile({
        filename: "@@user2\\music\\Test Artist\\Album\\01 - Test Title (Live Version).flac",
        username: "user2",
      });

      const track: TrackInfo = {
        title: "Test Title",
        artist: "Test Artist",
      };

      const { ranked } = service.rankResults([goodMatch, weakMatch], track, "track-1");

      expect(ranked.length).toBe(2);
      // Best match should be first
      expect(ranked[0].file.filename).toContain("Test Title");
      expect(ranked[0].score).toBeGreaterThanOrEqual(ranked[1].score);
    });

    it("filters previously rejected files", () => {
      const file1 = makeFile({
        filename: "@@user1\\music\\Artist\\01 - Title.flac",
        username: "user1",
      });
      const file2 = makeFile({
        filename: "@@user2\\music\\Artist\\01 - Title.flac",
        username: "user2",
      });
      const file3 = makeFile({
        filename: "@@user3\\music\\Artist\\01 - Title.flac",
        username: "user3",
      });

      // Reject files from user1 and user3
      const db = mockDb([
        "user1:@@user1\\music\\Artist\\01 - Title.flac",
        "user3:@@user3\\music\\Artist\\01 - Title.flac",
      ]);
      const service = makeService(db);

      const { ranked, diagnostics } = service.rankResults(
        [file1, file2, file3],
        { title: "Title", artist: "Artist" },
        "track-1",
      );

      // Only file2 should remain
      expect(ranked.length).toBe(1);
      expect(ranked[0].file.username).toBe("user2");
      expect(diagnostics).toContain("2 filtered by rejection memory");
    });

    it("filters by format", () => {
      const service = makeService();

      const flacFile = makeFile({ filename: "@@u\\music\\Artist\\01 - Track.flac" });
      const wavFile = makeFile({
        filename: "@@u\\music\\Artist\\01 - Track.wav",
        username: "user2",
      });
      const mp3File = makeFile({
        filename: "@@u\\music\\Artist\\01 - Track.mp3",
        username: "user3",
      });

      const { ranked } = service.rankResults(
        [flacFile, wavFile, mp3File],
        { title: "Track", artist: "Artist" },
        "track-1",
      );

      // wav is not in allowed formats (flac, mp3), so should be filtered
      expect(ranked.every((r) => !r.file.filename.endsWith(".wav"))).toBe(true);
    });

    it("filters by bitrate", () => {
      const service = makeService();

      const highBitrate = makeFile({ bitRate: 1411 });
      const lowBitrate = makeFile({
        filename: "@@u\\music\\Artist\\01 - Test Title.mp3",
        bitRate: 128,
        username: "user2",
      });
      const noBitrate = makeFile({
        filename: "@@u\\music\\Artist\\01 - Test Title.flac",
        bitRate: undefined,
        username: "user3",
      });

      const { ranked } = service.rankResults(
        [highBitrate, lowBitrate, noBitrate],
        { title: "Test Title", artist: "Artist" },
        "track-1",
      );

      // Low bitrate (128 < 320) should be filtered, null bitrate kept
      expect(ranked.every((r) => (r.file.bitRate ?? 999) >= 320)).toBe(true);
    });

    it("sorts by score descending", () => {
      const service = makeService();

      const exactMatch = makeFile({
        filename: "@@u1\\music\\Exact Artist\\01 - Exact Title.flac",
        username: "u1",
        length: 240,
      });
      const closeMatch = makeFile({
        filename: "@@u2\\music\\Exact Artist\\01 - Exact Titlee.flac",
        username: "u2",
        length: 240,
      });

      const { ranked } = service.rankResults(
        [closeMatch, exactMatch],
        { title: "Exact Title", artist: "Exact Artist", durationMs: 240000 },
        "track-1",
      );

      if (ranked.length >= 2) {
        expect(ranked[0].score).toBeGreaterThanOrEqual(ranked[1].score);
      }
    });

    it("builds diagnostics string with counts", () => {
      const db = mockDb(["user2:@@user2\\music\\Artist\\01 - Track.flac"]);
      const service = makeService(db);

      const files = [
        makeFile({ filename: "@@user1\\music\\Artist\\01 - Track.flac", username: "user1" }),
        makeFile({ filename: "@@user2\\music\\Artist\\01 - Track.flac", username: "user2" }),
        makeFile({ filename: "@@user3\\music\\Artist\\01 - Track.wav", username: "user3" }),
      ];

      const { diagnostics } = service.rankResults(
        files,
        { title: "Track", artist: "Artist" },
        "track-1",
      );

      expect(diagnostics).toContain("3 results");
      expect(diagnostics).toContain("1 filtered by rejection memory");
      expect(diagnostics).toContain("candidates");
    });

    it("converts file.length to durationMs for matching", () => {
      const service = makeService();

      const file = makeFile({
        filename: "@@u\\music\\Artist\\01 - Track.flac",
        length: 240, // seconds
      });

      // This implicitly tests that duration is used — if the duration matches,
      // the score should be higher than without duration info
      const { ranked } = service.rankResults(
        [file],
        { title: "Track", artist: "Artist", durationMs: 240000 },
        "track-1",
      );

      expect(ranked.length).toBe(1);
    });

    it("returns empty for empty input", () => {
      const service = makeService();

      const { ranked, diagnostics } = service.rankResults(
        [],
        { title: "Track", artist: "Artist" },
        "track-1",
      );

      expect(ranked).toEqual([]);
      expect(diagnostics).toContain("0 results");
      expect(diagnostics).toContain("0 candidates");
    });
  });

  // -----------------------------------------------------------------------
  // recordRejection
  // -----------------------------------------------------------------------
  describe("recordRejection", () => {
    it("inserts a permanent rejection (no expiry) by default", async () => {
      const db = mockDb();
      const service = makeService(db);

      await service.recordRejection("track-1", "user1:@@u\\file.flac", "validation_failed");

      expect(db.insert).toHaveBeenCalled();
      expect(db._insertValues[0].expiresAt).toBeNull();
    });

    it("passes expiresAt through for transient cooldown rejections", async () => {
      const db = mockDb();
      const service = makeService(db);
      const expiry = Date.now() + 60_000;

      await service.recordRejection("track-1", "user1:@@u\\file.flac", "timeout", expiry);

      expect(db._insertValues[0].expiresAt).toBe(expiry);
    });
  });

  // -----------------------------------------------------------------------
  // searchAndRank
  // -----------------------------------------------------------------------
  describe("searchAndRank", () => {
    it("returns ranked results sorted by score", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const goodMatch = makeFile({
        filename: "@@user1\\music\\Test Artist\\Album\\01 - Test Title.flac",
      });
      const weakMatch = makeFile({
        filename: "@@user2\\music\\Test Artist\\Album\\01 - Test Title (Live Version).flac",
        username: "user2",
      });

      vi.mocked(mock.rateLimitedSearch).mockResolvedValueOnce([
        goodMatch,
        weakMatch,
      ]);

      const track: TrackInfo = {
        title: "Test Title",
        artist: "Test Artist",
      };

      const { ranked } = await service.searchAndRank(track, "track-1");

      expect(ranked.length).toBe(2);
      expect(ranked[0].file.filename).toContain("Test Title");
      expect(ranked[0].score).toBeGreaterThanOrEqual(ranked[1].score);
    });

    it("filters disallowed formats", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const flacFile = makeFile({ filename: "@@u\\music\\Artist\\01 - Track.flac" });
      const wavFile = makeFile({
        filename: "@@u\\music\\Artist\\01 - Track.wav",
        username: "user2",
      });

      vi.mocked(mock.rateLimitedSearch).mockResolvedValueOnce([
        flacFile,
        wavFile,
      ]);

      const { ranked } = await service.searchAndRank({
        title: "Track",
        artist: "Artist",
      }, "track-1");

      expect(ranked.every((r) => !r.file.filename.endsWith(".wav"))).toBe(true);
      expect(ranked.length).toBe(1);
    });

    it("filters low bitrate files", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const highBitrate = makeFile({ bitRate: 1411 });
      const lowBitrate = makeFile({
        filename: "@@u\\music\\Artist\\01 - Track.mp3",
        bitRate: 128,
        username: "user2",
      });

      vi.mocked(mock.rateLimitedSearch).mockResolvedValueOnce([
        highBitrate,
        lowBitrate,
      ]);

      const { ranked } = await service.searchAndRank({
        title: "Test Title",
        artist: "Artist",
      }, "track-1");

      expect(ranked.every((r) => (r.file.bitRate ?? 0) >= 320)).toBe(true);
    });

    it("keeps files without bitrate info (null bitrate)", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const noBitrate = makeFile({ bitRate: undefined });

      vi.mocked(mock.rateLimitedSearch).mockResolvedValueOnce([noBitrate]);

      const { ranked } = await service.searchAndRank({
        title: "Test Title",
        artist: "Artist",
      }, "track-1");

      expect(ranked.length).toBe(1);
    });

    it("returns empty array when no matches", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      vi.mocked(mock.rateLimitedSearch).mockResolvedValueOnce([]);

      const { ranked } = await service.searchAndRank({
        title: "Nonexistent",
        artist: "Nobody",
      }, "track-1");

      expect(ranked).toEqual([]);
    });
  });

  // -----------------------------------------------------------------------
  // searchAndRank multi-strategy
  // -----------------------------------------------------------------------
  describe("searchAndRank multi-strategy", () => {
    it("returns results from first strategy when it succeeds", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const file = makeFile({
        filename: "@@user1\\music\\Artist\\Album\\01 - Title.flac",
      });
      vi.mocked(mock.rateLimitedSearch).mockResolvedValueOnce([file]);

      const result = await service.searchAndRank({
        title: "Title",
        artist: "Artist",
      }, "track-1");

      expect(result.ranked.length).toBe(1);
      expect(result.strategy).toBe("full");
      expect(result.strategyLog.length).toBe(1);
      expect(mock.rateLimitedSearch).toHaveBeenCalledTimes(1);
    });

    it("falls back to next strategy when first returns 0 candidates", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const file = makeFile({
        filename: "@@user1\\music\\Satori\\01 - Reliquia.flac",
      });
      vi.mocked(mock.rateLimitedSearch)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([file]);

      const result = await service.searchAndRank({
        title: "Reliquia - German Brigante Remix",
        artist: "Satori",
      }, "track-1");

      expect(result.ranked.length).toBe(1);
      expect(result.strategy).toBe("base-title");
      expect(result.strategyLog.length).toBe(2);
      expect(result.strategyLog[0].resultCount).toBe(0);
      expect(result.strategyLog[1].resultCount).toBe(1);
    });

    it("returns empty when all strategies fail", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      vi.mocked(mock.rateLimitedSearch).mockResolvedValue([]);

      const result = await service.searchAndRank({
        title: "Nonexistent Track",
        artist: "Unknown Artist",
      }, "track-1");

      expect(result.ranked.length).toBe(0);
      expect(result.strategyLog.length).toBeGreaterThanOrEqual(2);
      expect(result.strategyLog.every((s) => s.resultCount === 0)).toBe(true);
    });

    it("resumes from startIndex, skipping earlier strategies", async () => {
      const service = makeService();
      const mock = getSoulseekMock();
      vi.mocked(mock.rateLimitedSearch).mockResolvedValue([]);

      const track: TrackInfo = { title: "Test Title", artist: "Test Artist" };
      await service.searchAndRank(track, "track-1", 1);

      // Strategy 0 ("full": artist + title) must not have been searched
      const queries = vi.mocked(mock.rateLimitedSearch).mock.calls.map((c) => c[0]);
      expect(queries.length).toBeGreaterThan(0);
      expect(queries).not.toContain("Test Artist Test Title");
    });

    it("records all attempted strategies in strategyLog", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const file = makeFile({
        filename: "@@user1\\music\\Artist\\01 - Title.flac",
      });
      // First strategy returns nothing, second succeeds
      vi.mocked(mock.rateLimitedSearch)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([file]);

      const result = await service.searchAndRank({
        title: "Title",
        artist: "Artist",
      }, "track-1");

      // At least 2 strategies attempted, second has results
      expect(result.strategyLog.length).toBeGreaterThanOrEqual(2);
      expect(result.strategyLog[0].resultCount).toBe(0);
      // The last entry should have the results
      const lastEntry = result.strategyLog[result.strategyLog.length - 1];
      expect(lastEntry.resultCount).toBe(1);
    });
  });

  describe("candidate fallback on download failure", () => {
    beforeEach(() => {
      // Reset mocks that other tests may have set with mockImplementation/mockReturnValue
      vi.mocked(existsSync).mockReset().mockReturnValue(false);
      vi.mocked(readdirSync).mockReset().mockReturnValue([]);
      vi.mocked(parseFile).mockReset();
      mockSoulseekInstance.download.mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
      // Restore default mocks so later tests aren't affected
      mockSoulseekInstance.waitForDownload.mockReset().mockResolvedValue({
        id: "t1", username: "user1", filename: "file.flac",
        state: "Completed", bytesTransferred: 1000, size: 1000, percentComplete: 100,
      });
      mockSoulseekInstance.download.mockReset().mockResolvedValue(undefined);
      vi.mocked(existsSync).mockReset().mockReturnValue(false);
      vi.mocked(readdirSync).mockReset().mockReturnValue([]);
      vi.mocked(statSync).mockReset().mockReturnValue({ mtimeMs: 0 } as any);
      vi.mocked(parseFile).mockReset().mockResolvedValue({
        common: { title: "", artist: "", album: "" },
        format: { duration: undefined },
      } as any);
    });

    it("records rejection on download timeout so candidate is skipped on retry", async () => {
      const db = mockDb();
      const service = makeService(db);
      const mock = getSoulseekMock();

      vi.mocked(mock.download).mockResolvedValue(undefined);
      vi.mocked(mock.waitForDownload).mockRejectedValueOnce(
        new Error("Operation timed out"),
      );
      vi.mocked(existsSync).mockReturnValue(false);

      const file = makeFile({
        username: "acidzwan",
        filename: "@@acidzwan\\music\\Artist\\01 - Song.flac",
      });

      const result = await service.acquireAndMove(
        file, { title: "Song", artist: "Artist" }, "Playlist", "track-1",
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Operation timed out");
      const rejection = db._insertValues.find((v: any) =>
        v.fileKey === "acidzwan:@@acidzwan\\music\\Artist\\01 - Song.flac" &&
        v.reason?.includes("Download failed"),
      );
      expect(rejection).toBeDefined();
      // Transient failure — must be a cooldown, not a permanent blacklist
      expect(rejection.expiresAt).toBeGreaterThan(Date.now());
    });

    it("records rejection on peer rejection (Too many files)", async () => {
      const db = mockDb();
      const service = makeService(db);
      const mock = getSoulseekMock();

      vi.mocked(mock.download).mockResolvedValue(undefined);
      vi.mocked(mock.waitForDownload).mockRejectedValueOnce(
        new Error("Transfer rejected: Too many files"),
      );
      vi.mocked(existsSync).mockReturnValue(false);

      const file = makeFile({
        username: "busyuser",
        filename: "@@busyuser\\music\\song.flac",
      });

      const result = await service.acquireAndMove(
        file, { title: "Song", artist: "Artist" }, "Playlist", "track-1",
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Too many files");
      const rejection = db._insertValues.find((v: any) =>
        v.fileKey === "busyuser:@@busyuser\\music\\song.flac" &&
        v.reason?.includes("Download failed"),
      );
      expect(rejection).toBeDefined();
      expect(rejection.expiresAt).toBeGreaterThan(Date.now());
    });

    it("rejected candidates are filtered out on subsequent rankResults calls", () => {
      // Simulates the retry path: after a download failure records a rejection,
      // the next rankResults call should filter that candidate out.
      const file1 = makeFile({
        username: "acidzwan",
        filename: "@@acidzwan\\music\\Artist\\01 - Song.flac",
      });
      const file2 = makeFile({
        username: "isitme",
        filename: "@@isitme\\music\\Artist\\01 - Song.flac",
      });

      // Simulate acidzwan already rejected
      const db = mockDb(["acidzwan:@@acidzwan\\music\\Artist\\01 - Song.flac"]);
      const service = makeService(db);

      const { ranked } = service.rankResults(
        [file1, file2],
        { title: "Song", artist: "Artist" },
        "track-1",
      );

      // Only isitme should remain
      expect(ranked.length).toBe(1);
      expect(ranked[0].file.username).toBe("isitme");
    });

  });

  // -----------------------------------------------------------------------
  // verifyDownload (strictness levels)
  // -----------------------------------------------------------------------
  describe("verifyDownload", () => {
    const dummyFile = makeFile();

    describe("strict mode", () => {
      it("returns true when metadata matches well", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "strict" });

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "My Song", artist: "My Artist", album: "My Album" },
          format: { duration: 200, codec: "FLAC" },
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "My Song", artist: "My Artist", durationMs: 200_000 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(true);
      });

      it("rejects and records when score < 0.7", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "strict" });

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "Completely Different", artist: "Someone Else" },
          format: { duration: 60, codec: "FLAC" },
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "Expected Song", artist: "Expected Artist", durationMs: 300_000 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(false);
        expect(db.insert).toHaveBeenCalled();
      });

      it("rejects when duration difference > 5s", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "strict" });

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "My Song", artist: "My Artist" },
          format: { duration: 260, codec: "FLAC" }, // 260s vs expected 240s = 20s diff
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "My Song", artist: "My Artist", durationMs: 240_000 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(false);
        expect(db.insert).toHaveBeenCalled();
      });

      it("rejects and records when parseFile throws", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "strict" });

        vi.mocked(parseFile).mockRejectedValueOnce(new Error("corrupt"));

        const { valid } = await service.verifyDownload(
          "/tmp/bad.flac",
          { title: "Song", artist: "Artist" },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(false);
        expect(db.insert).toHaveBeenCalled();
      });
    });

    describe("moderate mode", () => {
      it("returns true when score > 0.5 and format is valid", async () => {
        const service = makeService();

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "My Song", artist: "My Artist", album: "My Album" },
          format: { duration: 200, codec: "FLAC" },
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "My Song", artist: "My Artist", durationMs: 200_000 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(true);
      });

      it("rejects when score <= 0.5", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "moderate" });

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "Totally Different", artist: "Someone Else" },
          format: { duration: 30, codec: "MP3" },
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "Expected Song", artist: "Expected Artist", durationMs: 300_000 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(false);
        expect(db.insert).toHaveBeenCalled();
      });

      it("rejects when duration mismatch > 30s in moderate mode", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "moderate" });

        // Title+artist match perfectly but duration is way off (radio edit vs extended mix)
        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "House Music Machine", artist: "Pedroz" },
          format: { duration: 354, codec: "FLAC" },
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "House Music Machine", artist: "Pedroz", durationMs: 193_000 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(false);
        expect(db._insertValues.some((v: any) =>
          v.reason?.includes("Duration mismatch"),
        )).toBe(true);
      });

      it("accepts when duration mismatch <= 30s in moderate mode", async () => {
        const service = makeService();

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "My Song", artist: "My Artist" },
          format: { duration: 220, codec: "FLAC" },
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "My Song", artist: "My Artist", durationMs: 200_000 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(true);
      });

      it("does not reject on duration when the expected track has no duration (0 = unknown)", async () => {
        // File-imported tracks store durationMs 0; the file's real duration
        // must not be treated as a mismatch against that placeholder.
        const service = makeService();

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "My Song", artist: "My Artist" },
          format: { duration: 354, codec: "FLAC" },
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "My Song", artist: "My Artist", durationMs: 0 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(true);
      });

      it("rejects and records when parseFile throws", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "moderate" });

        vi.mocked(parseFile).mockRejectedValueOnce(new Error("corrupt"));

        const { valid } = await service.verifyDownload(
          "/tmp/bad.flac",
          { title: "Song", artist: "Artist" },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(false);
        expect(db.insert).toHaveBeenCalled();
      });
    });

    describe("lenient mode", () => {
      it("returns true when file can be parsed regardless of metadata", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "lenient" });

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "Completely Wrong", artist: "Wrong Artist" },
          format: { duration: 1 },
        } as any);

        const { valid } = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "Expected Song", artist: "Expected Artist", durationMs: 300_000 },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(true);
        // Should NOT record a rejection
        expect(db.insert).not.toHaveBeenCalled();
      });

      it("rejects and records when file is corrupt (parseFile throws)", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "lenient" });

        vi.mocked(parseFile).mockRejectedValueOnce(new Error("corrupt"));

        const { valid } = await service.verifyDownload(
          "/tmp/bad.flac",
          { title: "Song", artist: "Artist" },
          "track-1",
          dummyFile,
        );

        expect(valid).toBe(false);
        expect(db.insert).toHaveBeenCalled();
      });
    });

    describe("verdict evidence (bg57)", () => {
      it("clean pass returns passed status with score, method and breakdown", async () => {
        const service = makeService();

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "My Song", artist: "My Artist", album: "My Album" },
          format: { duration: 200, codec: "FLAC" },
        } as any);

        const verdict = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "My Song", artist: "My Artist", durationMs: 200_000 },
          "track-1",
          dummyFile,
        );

        expect(verdict.valid).toBe(true);
        expect(verdict.status).toBe("passed");
        expect(verdict.method).toBe("tags");
        expect(verdict.score).toBeGreaterThan(0.6);
        expect(verdict.detail.threshold).toBe(0.5);
        expect(verdict.detail.margin).toBeCloseTo(verdict.score! - 0.5, 10);
        expect(verdict.detail.winner?.title).toBe("My Song");
        expect(verdict.detail.tags?.artist).toBe("My Artist");
        expect(verdict.detail.breakdown?.title).toBeGreaterThan(0.9);
        expect(verdict.detail.breakdown?.artist).toBeGreaterThan(0.9);
      });

      it("pass within SUSPECT_MARGIN of the threshold is downgraded to suspect", async () => {
        const service = makeService(undefined, { validationStrictness: "strict" });

        // Title exact (1.0), artist containment floor (0.7), file duration
        // unknown (0.5): composite ≈ 0.72 vs strict threshold 0.7 — a pass,
        // but only just.
        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "My Song", artist: "My Artist feat. Someone" },
          format: { codec: "FLAC" },
        } as any);

        const verdict = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "My Song", artist: "My Artist", durationMs: 200_000 },
          "track-1",
          dummyFile,
        );

        expect(verdict.valid).toBe(true);
        expect(verdict.status).toBe("suspect");
        expect(verdict.detail.margin).not.toBeNull();
        expect(verdict.detail.margin!).toBeLessThan(SUSPECT_MARGIN);
        expect(verdict.detail.reason).toContain("threshold");
      });

      it("untagged file whose path does not name the artist is not placed (bg92)", async () => {
        const db = mockDb();
        const service = makeService(db);

        // No tags at all; directories match nothing, so the winning candidate
        // is the unknown-artist fallback (title + duration only).
        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "", artist: "" },
          format: { duration: 240, codec: "FLAC" },
        } as any);

        const file = makeFile({
          filename: "@@user1\\stuff\\XYZ\\ABC\\01 One More Time.flac",
        });

        const verdict = await service.verifyDownload(
          "/tmp/01 One More Time.flac",
          { title: "One More Time", artist: "Daft Punk", durationMs: 240_000 },
          "track-1",
          file,
        );

        expect(verdict.valid).toBe(false);
        expect(verdict.status).toBe("failed");
        expect(verdict.detail.reason).toContain("Weak evidence");
        expect(verdict.detail.reason).toContain("no embedded");
        expect(db.insert).toHaveBeenCalled(); // rejection recorded → next candidate
      });

      it("untagged file whose path names the artist is still placed as suspect (bg92)", async () => {
        const service = makeService();

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "", artist: "" },
          format: { duration: 240, codec: "FLAC" },
        } as any);

        const file = makeFile({
          filename: "@@user1\\Music\\Daft Punk\\Discovery\\01 One More Time.flac",
        });

        const verdict = await service.verifyDownload(
          "/tmp/01 One More Time.flac",
          { title: "One More Time", artist: "Daft Punk", durationMs: 240_000 },
          "track-1",
          file,
        );

        expect(verdict.valid).toBe(true);
        expect(verdict.status).toBe("suspect");
        expect(verdict.method).toBe("path");
        expect(verdict.detail.reason).toContain("no embedded");
      });

      it("filename matches but embedded tags disagree (same artist, wrong title) → not placed (bg92)", async () => {
        const service = makeService();

        // Same artist, different title: not the tag-contradiction veto, but a
        // path-only pass the tags do not back up, which is no longer placed.
        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "Around the World", artist: "Daft Punk", album: "Discovery" },
          format: { duration: 240, codec: "FLAC" },
        } as any);

        const file = makeFile({
          filename: "@@user1\\Music\\Daft Punk - One More Time.flac",
        });

        const verdict = await service.verifyDownload(
          "/tmp/one more time.flac",
          { title: "One More Time", artist: "Daft Punk", durationMs: 240_000 },
          "track-1",
          file,
        );

        expect(verdict.valid).toBe(false);
        expect(verdict.status).toBe("failed");
        expect(verdict.detail.reason).toContain("Weak evidence");
        expect(verdict.detail.reason).toContain("tags disagree");
      });

      it("tag-contradiction veto: tags name a confidently-different artist → FAIL", async () => {
        const db = mockDb();
        const service = makeService(db);

        // Field case: expected "Jasno Swarez - 360", downloaded a generically
        // named "360.flac" (unknown-artist path candidate wins on title) whose
        // embedded tags are actually "Charli xcx - 360" — the wrong recording.
        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "360", artist: "Charli xcx", album: "Brat" },
          format: { duration: 200, codec: "FLAC" },
        } as any);

        const file = makeFile({ filename: "@@user1\\Music\\360.flac" });

        const verdict = await service.verifyDownload(
          "/tmp/360.flac",
          { title: "360", artist: "Jasno Swarez", durationMs: 200_000 },
          "track-1",
          file,
        );

        expect(verdict.valid).toBe(false);
        expect(verdict.status).toBe("failed");
        expect(verdict.detail.reason).toContain("Tag contradiction");
        expect(db.insert).toHaveBeenCalled(); // rejection recorded → re-search picks another file
      });

      it("veto does NOT fire for a collaborator credited in the tags (shared token)", async () => {
        const service = makeService();

        // Generic filename → unknown-artist path candidate wins; tags credit
        // only the collaborator "Elderbrook" (shared token with the expected
        // "CamelPhat, Elderbrook") → same artist → no veto.
        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "Cola", artist: "Elderbrook", album: "Cola" },
          format: { duration: 240, codec: "FLAC" },
        } as any);

        const file = makeFile({ filename: "@@user1\\Music\\Cola.flac" });

        const verdict = await service.verifyDownload(
          "/tmp/cola.flac",
          { title: "Cola", artist: "CamelPhat, Elderbrook", durationMs: 240_000 },
          "track-1",
          file,
        );

        expect(verdict.valid).toBe(true);
        expect(verdict.status).not.toBe("failed");
      });

      it("veto does NOT fire for a placeholder tag artist (Various Artists)", async () => {
        const service = makeService();

        // Generic filename → unknown-artist path candidate wins; compilation
        // placeholder tag is not a *different* artist, just an absent one →
        // no veto. It is still a path-only pass with no artist anywhere, so
        // it is not placed (bg92).
        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "One More Time", artist: "Various Artists", album: "Ministry of Sound" },
          format: { duration: 240, codec: "FLAC" },
        } as any);

        const file = makeFile({ filename: "@@user1\\Music\\One More Time.flac" });

        const verdict = await service.verifyDownload(
          "/tmp/one more time.flac",
          { title: "One More Time", artist: "Daft Punk", durationMs: 240_000 },
          "track-1",
          file,
        );

        expect(verdict.valid).toBe(false);
        expect(verdict.detail.reason).not.toContain("Tag contradiction");
        expect(verdict.detail.reason).toContain("Weak evidence");
      });

      it("tags that agree with the expected track pass cleanly (no false suspect)", async () => {
        const service = makeService();

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "One More Time", artist: "Daft Punk", album: "Discovery" },
          format: { duration: 240, codec: "FLAC" },
        } as any);

        // Generic filename — tags carry the real identity (album-rip shape)
        const file = makeFile({
          filename: "@@user1\\Music\\Daft Punk\\Discovery\\03 One More Time.flac",
        });

        const verdict = await service.verifyDownload(
          "/tmp/03 One More Time.flac",
          { title: "One More Time", artist: "Daft Punk", durationMs: 240_000 },
          "track-1",
          file,
        );

        expect(verdict.valid).toBe(true);
        expect(verdict.status).toBe("passed");
        expect(verdict.method).toBe("tags");
      });

      it("failed verdict carries the rejection reason and score", async () => {
        const db = mockDb();
        const service = makeService(db);

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "Totally Different", artist: "Someone Else" },
          format: { duration: 30, codec: "MP3" },
        } as any);

        const verdict = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "Expected Song", artist: "Expected Artist", durationMs: 300_000 },
          "track-1",
          dummyFile,
        );

        expect(verdict.valid).toBe(false);
        expect(verdict.status).toBe("failed");
        expect(verdict.detail.reason).toContain("below threshold");
        expect(verdict.score).not.toBeNull();
      });

      it("verdictColumns serializes a verdict for the downloads row", async () => {
        const service = makeService();

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "My Song", artist: "My Artist" },
          format: { duration: 200, codec: "FLAC" },
        } as any);

        const verdict = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "My Song", artist: "My Artist", durationMs: 200_000 },
          "track-1",
          dummyFile,
        );

        const cols = verdictColumns(verdict);
        expect(cols.verifyStatus).toBe(verdict.status);
        expect(cols.verifyScore).toBe(verdict.score);
        expect(cols.verifyMethod).toBe(verdict.method);
        expect(cols.verifiedAt).toBeGreaterThan(0);
        const detail = JSON.parse(cols.verifyDetail);
        expect(detail.strictness).toBe("moderate");
        expect(detail.breakdown.title).toBeGreaterThan(0.9);
      });

      it("lenient pass carries no score and records nothing", async () => {
        const db = mockDb();
        const service = makeService(db, { validationStrictness: "lenient" });

        vi.mocked(parseFile).mockResolvedValueOnce({
          common: { title: "Whatever", artist: "Whoever" },
          format: { duration: 1 },
        } as any);

        const verdict = await service.verifyDownload(
          "/tmp/file.flac",
          { title: "Song", artist: "Artist" },
          "track-1",
          dummyFile,
        );

        expect(verdict.status).toBe("passed");
        expect(verdict.score).toBeNull();
        expect(verdict.method).toBeNull();
        expect(db.insert).not.toHaveBeenCalled();
      });
    });
  });

  // -----------------------------------------------------------------------
  // acquireAndMove
  // -----------------------------------------------------------------------
  describe("acquireAndMove", () => {
    it("reuses existing download", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const file = makeFile({
        filename: "@@user1\\music\\Test Artist\\Album\\01 - Test Song.flac",
      });

      vi.mocked(parseFile).mockResolvedValueOnce({
        common: { title: "Test Song", artist: "Test Artist", album: "Album" },
        format: { duration: 240, codec: "FLAC" },
      } as any);

      vi.mocked(existsSync).mockImplementation((p) => {
        return String(p).includes("slskd-downloads");
      });

      const result = await service.acquireAndMove(
        file,
        { title: "Test Song", artist: "Test Artist" },
        "My Playlist",
        "db-track-1",
      );

      expect(result.success).toBe(true);
      expect(mock.download).not.toHaveBeenCalled();
      expect(mock.waitForDownload).not.toHaveBeenCalled();
    });

    it("downloads when file not found locally", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const file = makeFile({
        filename: "@@user1\\music\\Test Artist\\Album\\01 - Test Song.flac",
      });

      vi.mocked(parseFile).mockResolvedValueOnce({
        common: { title: "Test Song", artist: "Test Artist", album: "Album" },
        format: { duration: 240, codec: "FLAC" },
      } as any);

      let findCalls = 0;
      vi.mocked(existsSync).mockImplementation((p) => {
        if (String(p).includes("slskd-downloads")) {
          findCalls++;
          return findCalls > 1;
        }
        return false;
      });

      const result = await service.acquireAndMove(
        file,
        { title: "Test Song", artist: "Test Artist" },
        "My Playlist",
        "db-track-1",
      );

      expect(result.success).toBe(true);
      expect(mock.download).toHaveBeenCalledWith("user1", file.filename, file.size, "/app/downloads/My Playlist");
      expect(mock.waitForDownload).toHaveBeenCalledWith("user1", file.filename);
    });

    it("returns failure when file not found after download", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const file = makeFile({
        filename: "@@user1\\music\\Artist\\01 - Track.flac",
      });

      vi.mocked(existsSync).mockReturnValue(false);

      const result = await service.acquireAndMove(
        file,
        { title: "Track", artist: "Artist" },
        "Playlist",
        "db-track-1",
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Downloaded file not found");
    });

    it("returns failure when validation fails", async () => {
      const service = makeService();

      const file = makeFile({
        filename: "@@user1\\music\\Wrong Artist\\Album\\01 - Totally Wrong Song.flac",
      });

      vi.mocked(existsSync).mockImplementation((p) => {
        return String(p).includes("slskd-downloads");
      });

      vi.mocked(parseFile).mockResolvedValueOnce({
        common: { title: "Completely Different Song", artist: "Wrong Artist" },
        format: { duration: 60, codec: "FLAC" },
      } as any);

      const result = await service.acquireAndMove(
        file,
        { title: "Expected Song", artist: "Expected Artist" },
        "Playlist",
        "db-track-3",
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Validation failed");
    });
  });

  // -----------------------------------------------------------------------
  // findDownloadedFile (suffixed variants)
  // -----------------------------------------------------------------------
  describe("findDownloadedFile", () => {
    it("finds exact match in slskd downloads", async () => {
      const service = makeService();

      vi.mocked(existsSync).mockImplementation((p) => {
        return String(p).includes("slskd-downloads") && String(p).endsWith("Track.flac");
      });

      // acquireAndMove will call findDownloadedFile internally
      const file = makeFile({ filename: "@@user1\\music\\Artist\\Album\\Track.flac" });

      // Validation succeeds
      vi.mocked(parseFile).mockResolvedValueOnce({
        common: { title: "Track", artist: "Artist" },
        format: { duration: 200, codec: "FLAC" },
      } as any);

      const result = await service.acquireAndMove(
        file,
        { title: "Track", artist: "Artist" },
        "Playlist",
        "t1",
      );

      expect(mockSoulseekInstance.download).not.toHaveBeenCalled();
    });

    it("finds suffixed variant when exact match missing", async () => {
      const service = makeService();
      const mock = getSoulseekMock();

      const file = makeFile({
        filename: "@@user1\\music\\Artist\\Album\\Track.flac",
      });

      vi.mocked(existsSync).mockImplementation((p) => {
        const s = String(p);
        if (s.endsWith("Track.flac")) return false;
        if (s.includes("slskd-downloads") && !s.endsWith(".flac")) return true;
        return false;
      });
      vi.mocked(readdirSync).mockReturnValue(["Track_639091878895823617.flac" as any]);
      vi.mocked(statSync).mockReturnValue({ mtimeMs: Date.now() } as any);

      vi.mocked(parseFile).mockResolvedValueOnce({
        common: { title: "Track", artist: "Artist" },
        format: { duration: 200, codec: "FLAC" },
      } as any);

      const result = await service.acquireAndMove(
        file,
        { title: "Track", artist: "Artist" },
        "Playlist",
        "t1",
      );

      expect(mock.download).not.toHaveBeenCalled();
    });

    it("playlist constraint: finds file in the playlist folder (strategy 0)", () => {
      const service = makeService();

      vi.mocked(existsSync).mockImplementation((p) => {
        const s = String(p);
        return s === "/tmp/slskd-downloads/My Playlist/01 Track.flac" ||
               s === "/tmp/slskd-downloads/My Playlist";
      });

      const found = service.findDownloadedFile(
        "user1",
        "@@user1\\music\\Artist\\Album\\01 Track.flac",
        { playlistName: "My Playlist" },
      );

      expect(found).toBe("/tmp/slskd-downloads/My Playlist/01 Track.flac");
    });

    it("playlist constraint: does NOT claim a same-named file from another folder", () => {
      const service = makeService();

      // File exists only in a DIFFERENT playlist's folder
      vi.mocked(existsSync).mockImplementation((p) => {
        const s = String(p);
        return s === "/tmp/slskd-downloads" || s.includes("Other Playlist");
      });
      vi.mocked(readdirSync).mockImplementation(((p: any) => {
        if (String(p) === "/tmp/slskd-downloads") {
          return [{ name: "Other Playlist", isDirectory: () => true }];
        }
        return ["01 Track.flac"];
      }) as any);
      vi.mocked(statSync).mockReturnValue({ mtimeMs: Date.now(), size: 100 } as any);

      const found = service.findDownloadedFile(
        "user1",
        "@@user1\\music\\Artist\\Album\\01 Track.flac",
        { playlistName: "My Playlist" },
      );

      // Without playlist context the recursive scan would have grabbed it —
      // with context it must stay in its own folder
      expect(found).toBeNull();
    });

    it("expectedSize: rejects a file whose size does not match the transfer", () => {
      const service = makeService();

      vi.mocked(existsSync).mockImplementation((p) => {
        const s = String(p);
        return s === "/tmp/slskd-downloads/My Playlist/01 Track.flac" ||
               s === "/tmp/slskd-downloads/My Playlist";
      });
      vi.mocked(readdirSync).mockReturnValue([]);
      vi.mocked(statSync).mockReturnValue({ mtimeMs: Date.now(), size: 12345 } as any);

      const found = service.findDownloadedFile(
        "user1",
        "@@user1\\music\\Artist\\Album\\01 Track.flac",
        { playlistName: "My Playlist", expectedSize: 99999 },
      );

      expect(found).toBeNull();
    });
  });

  // -----------------------------------------------------------------------
  // moveToPlaylistFolder
  // -----------------------------------------------------------------------
  describe("moveToPlaylistFolder", () => {
    it("builds correct path with sanitized filenames", () => {
      const service = makeService();

      vi.mocked(existsSync).mockReturnValue(false);
      vi.mocked(renameSync).mockImplementation(() => undefined);

      const result = service.moveToPlaylistFolder(
        "/tmp/staging/file.flac",
        "My Playlist",
        { title: "Cool Song", artist: "The Artist" },
      );

      expect(result).toBe(
        "/tmp/test-downloads/My Playlist/The Artist - Cool Song.flac",
      );
      expect(mkdirSync).toHaveBeenCalledWith(
        "/tmp/test-downloads/My Playlist",
        { recursive: true },
      );
      expect(renameSync).toHaveBeenCalled();
    });

    it("sanitizes unsafe characters from filenames", () => {
      const service = makeService();

      vi.mocked(existsSync).mockReturnValue(false);
      vi.mocked(renameSync).mockImplementation(() => undefined);

      const result = service.moveToPlaylistFolder(
        "/tmp/staging/file.mp3",
        'Bad/Name:"test"',
        { title: 'Song: "Remix"', artist: "Art*ist" },
      );

      expect(result).not.toContain(":");
      expect(result).not.toContain('"');
      expect(result).not.toContain("*");
    });

    it("never overwrites a different file already placed under the name (iva7)", () => {
      const service = makeService();
      const taken = "/tmp/test-downloads/PL/Pryda - Aftermath.mp3";
      vi.mocked(existsSync).mockImplementation((p) => p === taken);
      vi.mocked(statSync).mockImplementation(
        (p) => ({ mtimeMs: 0, size: p === taken ? 900 : 1000 }) as any,
      );
      vi.mocked(renameSync).mockImplementation(() => undefined);

      const result = service.moveToPlaylistFolder("/tmp/staging/new.mp3", "PL", {
        title: "Aftermath",
        artist: "Pryda",
      });

      expect(result).toBe("/tmp/test-downloads/PL/Pryda - Aftermath (2).mp3");
    });

    it("re-placing the same file (same size) still overwrites (bg75)", () => {
      const service = makeService();
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(statSync).mockReturnValue({ mtimeMs: 0, size: 1000 } as any);
      vi.mocked(renameSync).mockImplementation(() => undefined);

      const result = service.moveToPlaylistFolder("/tmp/staging/new.mp3", "PL", {
        title: "Aftermath",
        artist: "Pryda",
      });

      expect(result).toBe("/tmp/test-downloads/PL/Pryda - Aftermath.mp3");
    });

    it("falls back to copy+delete when rename fails (cross-device)", () => {
      const service = makeService();

      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(renameSync).mockImplementation(() => {
        throw new Error("EXDEV: cross-device link not permitted");
      });
      vi.mocked(copyFileSync).mockImplementation(() => undefined);
      vi.mocked(unlinkSync).mockImplementation(() => undefined);

      service.moveToPlaylistFolder("/tmp/staging/file.flac", "Playlist", {
        title: "Song",
        artist: "Artist",
      });

      expect(copyFileSync).toHaveBeenCalled();
      expect(unlinkSync).toHaveBeenCalled();
    });

    it("skips mkdir when directory already exists", () => {
      const service = makeService();

      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(renameSync).mockImplementation(() => undefined);

      service.moveToPlaylistFolder("/tmp/staging/file.flac", "Existing", {
        title: "Song",
        artist: "Artist",
      });

      expect(mkdirSync).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // No standalone download methods
  // -----------------------------------------------------------------------
  describe("API surface", () => {
    it("does not expose a standalone downloadTrack method", () => {
      const service = makeService();
      expect((service as any).downloadTrack).toBeUndefined();
    });

    it("does not export DownloadReviewFn type", async () => {
      const mod = await import("../download-service.js");
      expect((mod as any).DownloadReviewFn).toBeUndefined();
    });
  });

  // -----------------------------------------------------------------------
  // Uploader-quality ranking (bg50)
  // -----------------------------------------------------------------------
  describe("uploader-quality tie-breaking", () => {
    const track: TrackInfo = { title: "Test Title", artist: "Test Artist" };

    function qualityFile(username: string, quality: Partial<SlskdFile>) {
      return makeFile({
        filename: `@@${username}\\music\\Test Artist\\Album\\01 - Test Title.flac`,
        username,
        ...quality,
      });
    }

    it("equal-score candidates: free-slot user wins over queued user", () => {
      const service = makeService();
      const queued = qualityFile("busy", { hasFreeUploadSlot: false, queueLength: 500, uploadSpeed: 999_999 });
      const free = qualityFile("free", { hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 50_000 });

      const { ranked } = service.rankResults([queued, free], track, "t1");

      expect(ranked.length).toBe(2);
      expect(ranked[0].file.username).toBe("free");
    });

    it("same slot status: shorter queue wins, then higher speed", () => {
      const service = makeService();
      const slowShortQueue = qualityFile("shortq", { hasFreeUploadSlot: false, queueLength: 2, uploadSpeed: 10_000 });
      const fastLongQueue = qualityFile("longq", { hasFreeUploadSlot: false, queueLength: 90, uploadSpeed: 900_000 });
      const fastShortQueue = qualityFile("fastshort", { hasFreeUploadSlot: false, queueLength: 2, uploadSpeed: 800_000 });

      const { ranked } = service.rankResults(
        [fastLongQueue, slowShortQueue, fastShortQueue], track, "t1",
      );

      expect(ranked.map((r) => r.file.username)).toEqual(["fastshort", "shortq", "longq"]);
    });

    it("clearly better fuzzy score still beats better queue stats", () => {
      const service = makeService();
      // Weak title match (extra noise words drag the score well below the
      // exact match's bucket) but perfect uploader quality
      const weakMatch = qualityFile("free", {
        filename: "@@free\\music\\Test Artist\\Album\\01 - Test Title Anthology Club Megamix.flac",
        hasFreeUploadSlot: true,
        queueLength: 0,
        uploadSpeed: 900_000,
      });
      const exact = qualityFile("busy", { hasFreeUploadSlot: false, queueLength: 300 });

      const { ranked } = service.rankResults([weakMatch, exact], track, "t1");

      expect(ranked[0].file.username).toBe("busy");
      expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    });

    it("missing quality fields degrade gracefully to score order", () => {
      const service = makeService();
      const a = qualityFile("legacy1", {});
      const b = qualityFile("legacy2", {});

      const { ranked } = service.rankResults([a, b], track, "t1");
      expect(ranked.length).toBe(2);
    });
  });

  // -----------------------------------------------------------------------
  // Path-aware candidate parsing (bg49) — album rips carry the artist in
  // the directory path, not the filename
  // -----------------------------------------------------------------------
  describe("path-aware artist inference", () => {
    const albumRipTrack: TrackInfo = {
      title: "One More Time",
      artist: "Daft Punk",
    };

    it("ranks Artist/Album/01 Title.flac album rips (artist from grandparent dir)", () => {
      const service = makeService();
      const file = makeFile({
        filename: "@@user1\\Music\\Daft Punk\\Discovery\\01 One More Time.flac",
      });

      const { ranked, diagnostics } = service.rankResults([file], albumRipTrack, "track-1");

      expect(ranked.length).toBe(1);
      expect(ranked[0].score).toBeGreaterThan(0.8);
      expect(diagnostics).not.toContain("artist mismatch");
    });

    it("passes the gate for '01 - Title.mp3' with artist only in the folder name", () => {
      const service = makeService();
      const file = makeFile({
        filename: "@@user1\\shares\\Daft Punk - Discovery\\01 - One More Time.mp3",
      });

      const { ranked } = service.rankResults([file], albumRipTrack, "track-1");

      expect(ranked.length).toBe(1);
      expect(ranked[0].score).toBeGreaterThan(0.8);
    });

    it("still rejects wrong-artist files when the artist IS parseable from the filename", () => {
      const service = makeService();
      const file = makeFile({
        filename: "@@user1\\music\\Completely Different Band - One More Time.flac",
      });

      const { ranked, diagnostics } = service.rankResults([file], albumRipTrack, "track-1");

      expect(ranked.length).toBe(0);
      expect(diagnostics).toContain("rejected by artist mismatch");
    });

    it("rejects flat files with no artist anywhere in the path (bg79)", () => {
      const service = makeService();
      const file = makeFile({
        filename: "@@user1\\01 One More Time.flac",
      });

      const { ranked } = service.rankResults([file], albumRipTrack, "track-1");

      // No artist evidence at all: this is what a title-only search returns
      // for same-titled songs by other artists.
      expect(ranked.length).toBe(0);
    });

    it("ranks artist-unknown files at reduced score when the path mentions the artist", () => {
      const service = makeService();
      const file = makeFile({
        filename: `@@user1\\Mixes ${albumRipTrack.artist} and others\\CD1\\01 One More Time.flac`,
      });

      const { ranked } = service.rankResults([file], albumRipTrack, "track-1");

      // Not rejected — but scored below a path-confirmed artist match
      expect(ranked.length).toBe(1);
      expect(ranked[0].score).toBeGreaterThanOrEqual(0.3);
      expect(ranked[0].score).toBeLessThan(0.9);
    });

    it("parses numeric artists: '50 Cent - In Da Club.mp3' keeps artist '50 Cent'", async () => {
      const { trackInfoCandidatesFromFilename } = await import("../download-service.js");
      const candidates = trackInfoCandidatesFromFilename(
        "@@user1\\rap\\50 Cent - In Da Club.mp3",
      );

      expect(candidates[0]).toMatchObject({
        artist: "50 Cent",
        title: "In Da Club",
      });
    });

    it("parses '01 - Artist - Title' with the track number stripped", async () => {
      const { trackInfoCandidatesFromFilename } = await import("../download-service.js");
      const candidates = trackInfoCandidatesFromFilename(
        "@@user1\\music\\01 - Daft Punk - One More Time.flac",
      );

      expect(candidates).toContainEqual(
        expect.objectContaining({ artist: "Daft Punk", title: "One More Time" }),
      );
    });

    it("validates untagged album-rip downloads via the directory path (moderate)", async () => {
      const service = makeService();

      // Untagged file — no metadata at all, only the codec
      vi.mocked(parseFile).mockResolvedValueOnce({
        common: { title: "", artist: "" },
        format: { duration: 240, codec: "FLAC" },
      } as any);

      const file = makeFile({
        filename: "@@user1\\Music\\Daft Punk\\Discovery\\01 One More Time.flac",
      });

      const { valid } = await service.verifyDownload(
        "/tmp/01 One More Time.flac",
        { ...albumRipTrack, durationMs: 240_000 },
        "track-1",
        file,
      );

      expect(valid).toBe(true);
    });

    it("still rejects untagged downloads whose path matches nothing", async () => {
      const db = mockDb();
      const service = makeService(db);

      vi.mocked(parseFile).mockResolvedValueOnce({
        common: { title: "", artist: "" },
        format: { duration: 240, codec: "FLAC" },
      } as any);

      const file = makeFile({
        filename: "@@user1\\stuff\\Some Band\\Live Bootlegs\\07 Anthem.flac",
      });

      const { valid } = await service.verifyDownload(
        "/tmp/07 Anthem.flac",
        { ...albumRipTrack, durationMs: 240_000 },
        "track-1",
        file,
      );

      expect(valid).toBe(false);
      expect(db.insert).toHaveBeenCalled();
    });
  });
});
