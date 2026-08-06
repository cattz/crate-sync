import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";
import type { Config } from "../../config.js";
import { ReviewService } from "../review-service.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

function createTestDb() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("journal_mode = WAL");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });
  return { db, sqlite };
}

const TEST_CONFIG: Config = {
  spotify: { clientId: "", clientSecret: "", redirectUri: "" },
  lexicon: {
    url: "http://localhost:48624",
    downloadRoot: "/tmp/test-dl",
    tagCategory: { name: "Spotify Playlists", color: "#1DB954" },
  },
  soulseek: { slskdUrl: "http://localhost:5030", slskdApiKey: "test", searchDelayMs: 0, downloadDir: "/tmp/slskd-downloads" },
  matching: { autoAcceptThreshold: 0.9, reviewThreshold: 0.7 },
  download: { formats: ["flac", "mp3"], minBitrate: 320, concurrency: 2, validationStrictness: "moderate" },
  jobRunner: { pollIntervalMs: 1000 },
};

// TEST_CONFIG omits the optional artist-reject gate; rescore tests need it
// explicitly set to exercise bg63's behavior.
const RESCORE_CONFIG: Config = {
  ...TEST_CONFIG,
  matching: { ...TEST_CONFIG.matching, artistRejectThreshold: 0.3, nearMissThreshold: 0.5 },
};

function seedTrack(db: ReturnType<typeof drizzle<typeof schema>>, title: string, artist: string) {
  const id = crypto.randomUUID();
  const now = Date.now();
  db.insert(schema.tracks)
    .values({
      id,
      spotifyId: `sp-${id.slice(0, 8)}`,
      title,
      artist,
      album: "Test Album",
      durationMs: 200_000,
      isrc: "US1234567890",
      spotifyUri: `spotify:track:${id.slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

function seedPlaylist(db: ReturnType<typeof drizzle<typeof schema>>, name: string, trackIds: string[]) {
  const id = crypto.randomUUID();
  const now = Date.now();
  db.insert(schema.playlists)
    .values({
      id,
      spotifyId: `sp-pl-${id.slice(0, 8)}`,
      name,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  for (let i = 0; i < trackIds.length; i++) {
    db.insert(schema.playlistTracks)
      .values({
        id: crypto.randomUUID(),
        playlistId: id,
        trackId: trackIds[i],
        position: i,
        addedAt: now,
      })
      .run();
  }

  return id;
}

function seedMatch(
  db: ReturnType<typeof drizzle<typeof schema>>,
  sourceId: string,
  targetId: string,
  status: "pending" | "confirmed" | "rejected",
  opts?: { parkedAt?: number; targetMeta?: string },
) {
  const id = crypto.randomUUID();
  const now = Date.now();
  db.insert(schema.matches)
    .values({
      id,
      sourceType: "spotify",
      sourceId,
      targetType: "lexicon",
      targetId,
      score: 0.82,
      confidence: "review",
      method: "fuzzy",
      status,
      targetMeta: opts?.targetMeta ?? JSON.stringify({ title: "Lex Track", artist: "Lex Artist", album: "Lex Album", durationMs: 200_000 }),
      parkedAt: opts?.parkedAt ?? (status === "pending" ? now : undefined),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

// ===========================================================================
// Tests
// ===========================================================================

describe("ReviewService", () => {
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let sqlite: InstanceType<typeof Database>;
  let svc: ReviewService;

  beforeEach(() => {
    const result = createTestDb();
    db = result.db;
    sqlite = result.sqlite;
    svc = ReviewService.fromDb(TEST_CONFIG, db);
  });

  afterEach(() => {
    sqlite.close();
  });

  // =========================================================================
  // getPending
  // =========================================================================
  describe("getPending", () => {
    it("returns only pending matches", async () => {
      const trackId1 = seedTrack(db, "Track 1", "Artist 1");
      const trackId2 = seedTrack(db, "Track 2", "Artist 2");
      const trackId3 = seedTrack(db, "Track 3", "Artist 3");

      seedMatch(db, trackId1, "lex-1", "pending");
      seedMatch(db, trackId2, "lex-2", "confirmed");
      seedMatch(db, trackId3, "lex-3", "rejected");

      const pending = await svc.getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0].spotifyTrack.title).toBe("Track 1");
    });

    it("filters by playlist when playlistId provided", async () => {
      const trackId1 = seedTrack(db, "Track A", "Artist A");
      const trackId2 = seedTrack(db, "Track B", "Artist B");

      const pl1 = seedPlaylist(db, "Playlist 1", [trackId1]);
      seedPlaylist(db, "Playlist 2", [trackId2]);

      seedMatch(db, trackId1, "lex-1", "pending");
      seedMatch(db, trackId2, "lex-2", "pending");

      const pending = await svc.getPending(pl1);
      expect(pending).toHaveLength(1);
      expect(pending[0].spotifyTrack.title).toBe("Track A");
    });

    it("includes track details from stored metadata", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      seedPlaylist(db, "Test PL", [trackId]);
      seedMatch(db, trackId, "lex-1", "pending", {
        targetMeta: JSON.stringify({ title: "Lex Song", artist: "Lex Artist", album: "Lex Album", durationMs: 300_000 }),
      });

      const pending = await svc.getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0].spotifyTrack.title).toBe("My Song");
      expect(pending[0].spotifyTrack.artist).toBe("My Artist");
      expect(pending[0].lexiconTrack.title).toBe("Lex Song");
      expect(pending[0].lexiconTrack.artist).toBe("Lex Artist");
    });

    it("sorts by parkedAt ASC (FIFO)", async () => {
      const trackId1 = seedTrack(db, "First", "A");
      const trackId2 = seedTrack(db, "Second", "B");
      const trackId3 = seedTrack(db, "Third", "C");

      seedMatch(db, trackId3, "lex-3", "pending", { parkedAt: 3000 });
      seedMatch(db, trackId1, "lex-1", "pending", { parkedAt: 1000 });
      seedMatch(db, trackId2, "lex-2", "pending", { parkedAt: 2000 });

      const pending = await svc.getPending();
      expect(pending).toHaveLength(3);
      expect(pending[0].spotifyTrack.title).toBe("First");
      expect(pending[1].spotifyTrack.title).toBe("Second");
      expect(pending[2].spotifyTrack.title).toBe("Third");
    });

    it("returns empty array when no pending matches", async () => {
      const pending = await svc.getPending();
      expect(pending).toEqual([]);
    });

    it("resolves playlist name", async () => {
      const trackId = seedTrack(db, "Song", "Artist");
      seedPlaylist(db, "My Cool Playlist", [trackId]);
      seedMatch(db, trackId, "lex-1", "pending");

      const pending = await svc.getPending();
      expect(pending[0].playlistName).toBe("My Cool Playlist");
    });
  });

  // =========================================================================
  // confirm
  // =========================================================================
  describe("confirm", () => {
    it("confirms a pending match", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      await svc.confirm(matchId);

      const match = await db.query.matches.findFirst({
        where: eq(schema.matches.id, matchId),
      });
      expect(match).toBeDefined();
      expect(match!.status).toBe("confirmed");
    });

    it("is idempotent on already-confirmed matches", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "confirmed");

      // Should not throw
      await svc.confirm(matchId);

      const match = await db.query.matches.findFirst({
        where: eq(schema.matches.id, matchId),
      });
      expect(match!.status).toBe("confirmed");
    });

    it("throws for non-existent match", async () => {
      await expect(svc.confirm("non-existent")).rejects.toThrow("Match not found");
    });

    it("does not create a download entry", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      await svc.confirm(matchId);

      const downloads = db.select().from(schema.downloads).all();
      expect(downloads).toHaveLength(0);
    });
  });

  // =========================================================================
  // sibling supersede on confirm (bg61)
  // =========================================================================
  describe("sibling pending matches on confirm (bg61)", () => {
    it("confirming one Lexicon match retires other pending Lexicon matches for the track", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const siblingId = seedMatch(db, trackId, "lex-old", "pending");
      const matchId = seedMatch(db, trackId, "lex-new", "pending");

      await svc.confirm(matchId);

      const sibling = await db.query.matches.findFirst({
        where: eq(schema.matches.id, siblingId),
      });
      expect(sibling!.status).toBe("rejected");
      // Original method kept — NOT "manual": lands in the re-evaluable
      // system-rejected pool, never in user-rejection memory.
      expect(sibling!.method).toBe("fuzzy");
    });

    it("does not write a corpus label for the superseded sibling", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const siblingId = seedMatch(db, trackId, "lex-old", "pending");
      const matchId = seedMatch(db, trackId, "lex-new", "pending");

      await svc.confirm(matchId);

      // Only the confirmed match gets a label; the sibling was never judged,
      // so no false_positive must be recorded for it.
      const labels = db.select().from(schema.matchLabels).all();
      expect(labels).toHaveLength(1);
      expect(labels[0].label).toBe("confirmed_good");
    });

    it("leaves confirmed and rejected siblings untouched", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const rejectedId = seedMatch(db, trackId, "lex-a", "rejected");
      const confirmedId = seedMatch(db, trackId, "lex-b", "confirmed");
      const matchId = seedMatch(db, trackId, "lex-new", "pending");

      await svc.confirm(matchId);

      const rejected = await db.query.matches.findFirst({ where: eq(schema.matches.id, rejectedId) });
      const confirmed = await db.query.matches.findFirst({ where: eq(schema.matches.id, confirmedId) });
      expect(rejected!.status).toBe("rejected");
      expect(confirmed!.status).toBe("confirmed");
    });

    it("does not touch pending matches of OTHER tracks", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const otherTrackId = seedTrack(db, "Other", "Artist");
      const otherPendingId = seedMatch(db, otherTrackId, "lex-other", "pending");
      const matchId = seedMatch(db, trackId, "lex-new", "pending");

      await svc.confirm(matchId);

      const other = await db.query.matches.findFirst({
        where: eq(schema.matches.id, otherPendingId),
      });
      expect(other!.status).toBe("pending");
    });

    it("manualAssign also retires unrelated pending Lexicon siblings", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const siblingId = seedMatch(db, trackId, "lex-old", "pending");
      const matchId = seedMatch(db, trackId, "lex-proposed", "pending");

      await svc.manualAssign(matchId, "lex-chosen", {
        title: "Chosen",
        artist: "Artist",
      });

      const sibling = await db.query.matches.findFirst({
        where: eq(schema.matches.id, siblingId),
      });
      expect(sibling!.status).toBe("rejected");
      expect(sibling!.method).toBe("fuzzy");
    });
  });

  // =========================================================================
  // reject
  // =========================================================================
  describe("reject", () => {
    it("rejects a pending match", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      await svc.reject(matchId);

      const match = await db.query.matches.findFirst({
        where: eq(schema.matches.id, matchId),
      });
      expect(match!.status).toBe("rejected");
    });

    it("queues a search job on rejection (bg66)", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      seedPlaylist(db, "Test PL", [trackId]);
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      await svc.reject(matchId);

      const jobs = db.select().from(schema.jobs).all();
      expect(jobs).toHaveLength(1);
      expect(jobs[0].type).toBe("search");
      expect(jobs[0].status).toBe("queued");
      const payload = JSON.parse(jobs[0].payload!);
      expect(payload.trackId).toBe(trackId);
    });

    it("is idempotent on already-rejected matches", async () => {
      const trackId = seedTrack(db, "Track", "Artist");
      seedPlaylist(db, "Test PL", [trackId]);
      const matchId = seedMatch(db, trackId, "lex-1", "rejected");

      // Should not throw
      await svc.reject(matchId);

      // Should not queue a duplicate search job
      const jobs = db.select().from(schema.jobs).all();
      expect(jobs).toHaveLength(0);
    });

    it("throws for non-existent match", async () => {
      await expect(svc.reject("non-existent")).rejects.toThrow("Match not found");
    });
  });

  // =========================================================================
  // manualAssign (bg45)
  // =========================================================================
  describe("manualAssign", () => {
    function seedActiveDownload(trackId: string, status: "wishlisted" | "pending" | "downloading") {
      const id = crypto.randomUUID();
      db.insert(schema.downloads)
        .values({ id, trackId, status, origin: "not_found", createdAt: Date.now() })
        .run();
      return id;
    }

    it("links to a DIFFERENT Lexicon track: confirms the chosen pair, retires the near-miss, ends downloads", async () => {
      const trackId = seedTrack(db, "Song", "Artist");
      const matchId = seedMatch(db, trackId, "lex-nearmiss", "pending");
      seedActiveDownload(trackId, "wishlisted");
      seedActiveDownload(trackId, "downloading");

      const result = await svc.manualAssign(matchId, "lex-correct", {
        title: "Song (Original Mix)",
        artist: "Artist",
        durationMs: 400_000,
      });

      expect(result.downloadsCleaned).toBe(2);

      // Near-miss retired as a manual rejection (never re-proposed)
      const nearMiss = db.select().from(schema.matches).all().find((m) => m.id === matchId)!;
      expect(nearMiss.status).toBe("rejected");
      expect(nearMiss.method).toBe("manual");

      // Chosen pair is a confirmed manual match
      const confirmed = db
        .select()
        .from(schema.matches)
        .all()
        .find((m) => m.targetId === "lex-correct");
      expect(confirmed).toBeTruthy();
      expect(confirmed!.status).toBe("confirmed");
      expect(confirmed!.method).toBe("manual");
      expect(confirmed!.score).toBe(1);
      expect(JSON.parse(confirmed!.targetMeta!).title).toBe("Song (Original Mix)");

      // Active downloads gone
      expect(db.select().from(schema.downloads).all()).toHaveLength(0);
    });

    it("assigning the SAME target the near-miss proposed just confirms it", async () => {
      const trackId = seedTrack(db, "Song", "Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      await svc.manualAssign(matchId, "lex-1", { title: "Lex Track", artist: "Lex Artist" });

      const match = db.select().from(schema.matches).all().find((m) => m.id === matchId)!;
      expect(match.status).toBe("confirmed");
      expect(match.method).toBe("manual");
    });

    it("records a false_positive label for the near-miss and confirmed_good for the chosen track", async () => {
      const trackId = seedTrack(db, "Song", "Artist");
      const matchId = seedMatch(db, trackId, "lex-nearmiss", "pending");

      await svc.manualAssign(matchId, "lex-correct", { title: "Song", artist: "Artist" });

      const labels = db.select().from(schema.matchLabels).all();
      expect(labels.some((l) => l.label === "false_positive")).toBe(true);
      expect(labels.some((l) => l.label === "confirmed_good")).toBe(true);
    });

    it("rejects non-pending matches", async () => {
      const trackId = seedTrack(db, "Song", "Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "confirmed");

      await expect(
        svc.manualAssign(matchId, "lex-2", { title: "X", artist: "Y" }),
      ).rejects.toThrow("Unexpected match status");
    });

    it("throws for a missing match", async () => {
      await expect(
        svc.manualAssign("nope", "lex-1", { title: "X", artist: "Y" }),
      ).rejects.toThrow("Match not found");
    });
  });

  // =========================================================================
  // placed-file reviews (bg57 — spotify→soulseek matches from library_verify)
  // =========================================================================
  describe("placed-file reviews (bg57)", () => {
    function seedPlacedReview(trackId: string) {
      const downloadId = crypto.randomUUID();
      const now = Date.now();
      db.insert(schema.downloads)
        .values({
          id: downloadId,
          trackId,
          status: "done",
          origin: "not_found",
          filePath: "/tmp/lexicon/TestPL/file.flac",
          sourceId: "soulseek",
          sourceKey: "user1:@@user1\\music\\file.flac",
          sourceMeta: JSON.stringify({ username: "user1", filename: "@@user1\\music\\file.flac" }),
          verifyStatus: "suspect",
          createdAt: now,
        })
        .run();

      const matchId = crypto.randomUUID();
      db.insert(schema.matches)
        .values({
          id: matchId,
          sourceType: "spotify",
          sourceId: trackId,
          targetType: "soulseek",
          targetId: downloadId,
          score: 0.55,
          confidence: "review",
          method: "placed",
          status: "pending",
          targetMeta: JSON.stringify({
            title: "Wrong Song",
            artist: "Wrong Artist",
            filePath: "/tmp/lexicon/TestPL/file.flac",
            verifyReason: "Passed within 0.1 of threshold",
          }),
          parkedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      return { matchId, downloadId };
    }

    it("getPending includes placed-file reviews with targetType, filePath and note", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      seedPlacedReview(trackId);

      const pending = await svc.getPending();
      expect(pending).toHaveLength(1);
      expect(pending[0].targetType).toBe("soulseek");
      expect(pending[0].filePath).toBe("/tmp/lexicon/TestPL/file.flac");
      expect(pending[0].note).toContain("threshold");
      expect(pending[0].lexiconTrack.title).toBe("Wrong Song");
      expect(pending[0].fingerprint).toBeUndefined();
    });

    it("getPending surfaces the fingerprint outcome for the audio badge", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      const { matchId } = seedPlacedReview(trackId);
      const meta = {
        title: "Wrong Song",
        artist: "Wrong Artist",
        filePath: "/tmp/lexicon/TestPL/file.flac",
        verifyReason: "flagged",
        fingerprint: {
          status: "contradicted",
          recording: { artist: "Rick Astley", title: "Never Gonna Give You Up" },
          detail: 'Audio identifies as "Rick Astley - Never Gonna Give You Up" (similarity 0.05)',
        },
      };
      db.update(schema.matches)
        .set({ targetMeta: JSON.stringify(meta) })
        .where(eq(schema.matches.id, matchId))
        .run();

      const pending = await svc.getPending();
      expect(pending[0].fingerprint?.status).toBe("contradicted");
      expect(pending[0].fingerprint?.recording?.artist).toBe("Rick Astley");
      expect(pending[0].fingerprint?.detail).toContain("similarity");
    });

    it("confirm settles the download verdict as manually passed", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      const { matchId, downloadId } = seedPlacedReview(trackId);

      await svc.confirm(matchId);

      const dl = db.select().from(schema.downloads).where(eq(schema.downloads.id, downloadId)).get();
      expect(dl!.verifyStatus).toBe("passed");
      expect(dl!.verifyMethod).toBe("manual");
      expect(dl!.status).toBe("done");

      const labels = db.select().from(schema.matchLabels).all();
      expect(labels).toHaveLength(1);
      expect(labels[0].label).toBe("confirmed_good");
      expect(labels[0].context).toBe("post-download");
    });

    it("reject fails the verdict, records rejection memory, labels, and re-queues", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      seedPlaylist(db, "Test PL", [trackId]);
      const { matchId, downloadId } = seedPlacedReview(trackId);

      await svc.reject(matchId);

      const dl = db.select().from(schema.downloads).where(eq(schema.downloads.id, downloadId)).get();
      expect(dl!.verifyStatus).toBe("failed");
      expect(dl!.verifyMethod).toBe("manual");
      // File path untouched — deletion only happens through the downloads UI
      expect(dl!.filePath).toBe("/tmp/lexicon/TestPL/file.flac");

      const rejections = db.select().from(schema.rejections).all();
      expect(rejections).toHaveLength(1);
      expect(rejections[0].trackId).toBe(trackId);
      expect(rejections[0].fileKey).toBe("user1:@@user1\\music\\file.flac");
      expect(rejections[0].expiresAt).toBeNull(); // permanent

      const labels = db.select().from(schema.matchLabels).all();
      expect(labels[0].label).toBe("false_positive");
      expect(labels[0].context).toBe("post-download");

      // Re-search queued (bg66) — release to normal download search
      const jobs = db.select().from(schema.jobs).where(eq(schema.jobs.type, "search")).all();
      expect(jobs).toHaveLength(1);
      expect(JSON.parse(jobs[0].payload!).trackId).toBe(trackId);
    });
  });

  // =========================================================================
  // match labels corpus (bg58)
  // =========================================================================
  describe("match labels (bg58)", () => {
    it("confirm records a confirmed_good label with the full feature payload", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      await svc.confirm(matchId);

      const labels = db.select().from(schema.matchLabels).all();
      expect(labels).toHaveLength(1);
      expect(labels[0].label).toBe("confirmed_good");
      expect(labels[0].source).toBe("review");
      expect(labels[0].context).toBe("lexicon");
      expect(labels[0].matchId).toBe(matchId);
      expect(labels[0].trackId).toBe(trackId);
      expect(labels[0].score).toBe(0.82);
      expect(labels[0].method).toBe("fuzzy");

      const expected = JSON.parse(labels[0].expected);
      expect(expected.title).toBe("My Song");
      expect(expected.artist).toBe("My Artist");
      expect(expected.durationMs).toBe(200_000);

      const candidate = JSON.parse(labels[0].candidate);
      expect(candidate.title).toBe("Lex Track");
      expect(candidate.artist).toBe("Lex Artist");
    });

    it("reject records a false_positive label with the original matcher method", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      await svc.reject(matchId);

      const labels = db.select().from(schema.matchLabels).all();
      expect(labels).toHaveLength(1);
      expect(labels[0].label).toBe("false_positive");
      // The label must carry the ORIGINAL method (fuzzy), not the manual
      // override the rejection writes to the match row.
      expect(labels[0].method).toBe("fuzzy");
      expect(labels[0].score).toBe(0.82);
    });

    it("idempotent re-confirm does not duplicate labels", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      await svc.confirm(matchId);
      await svc.confirm(matchId); // no-op

      const labels = db.select().from(schema.matchLabels).all();
      expect(labels).toHaveLength(1);
    });

    it("carries the match breakdown into the label when present", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");
      const breakdown = JSON.stringify({ title: 0.95, artist: 0.9, album: null, duration: 0.8 });
      db.update(schema.matches)
        .set({ breakdown })
        .where(eq(schema.matches.id, matchId))
        .run();

      await svc.confirm(matchId);

      const labels = db.select().from(schema.matchLabels).all();
      expect(labels[0].breakdown).toBe(breakdown);
    });

    it("labeling failure does not block the review action", async () => {
      const trackId = seedTrack(db, "My Song", "My Artist");
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      // Service with a broken label repo — confirm must still succeed
      const broken = new ReviewService(TEST_CONFIG, {
        matches: (svc as any).matches,
        matchLabels: {
          insert: () => { throw new Error("boom"); },
          deleteByMatchId: () => { throw new Error("boom"); },
          findByLabel: () => [],
          findAll: () => [],
        },
        tracks: (svc as any).trackRepo,
        playlists: (svc as any).playlistRepo,
        playlistTracks: (svc as any).playlistTrackRepo,
        downloads: (svc as any).downloadRepo,
      });

      await broken.confirm(matchId);

      const match = await db.query.matches.findFirst({
        where: eq(schema.matches.id, matchId),
      });
      expect(match!.status).toBe("confirmed");
      expect(db.select().from(schema.matchLabels).all()).toHaveLength(0);
    });
  });

  // =========================================================================
  // bulkConfirm
  // =========================================================================
  describe("bulkConfirm", () => {
    it("confirms multiple pending matches", async () => {
      const t1 = seedTrack(db, "Track 1", "A");
      const t2 = seedTrack(db, "Track 2", "B");
      const t3 = seedTrack(db, "Track 3", "C");

      const m1 = seedMatch(db, t1, "lex-1", "pending");
      const m2 = seedMatch(db, t2, "lex-2", "pending");
      const m3 = seedMatch(db, t3, "lex-3", "pending");

      const result = await svc.bulkConfirm([m1, m2, m3]);
      expect(result.confirmed).toBe(3);
    });

    it("skips already confirmed (counted via idempotent behavior)", async () => {
      const t1 = seedTrack(db, "Track 1", "A");
      const t2 = seedTrack(db, "Track 2", "B");

      const m1 = seedMatch(db, t1, "lex-1", "pending");
      const m2 = seedMatch(db, t2, "lex-2", "confirmed");

      const result = await svc.bulkConfirm([m1, m2]);
      // m1 confirmed, m2 is idempotent (no-op but counted)
      expect(result.confirmed).toBe(2);
    });

    it("returns { confirmed: 0 } for empty array", async () => {
      const result = await svc.bulkConfirm([]);
      expect(result.confirmed).toBe(0);
    });
  });

  // =========================================================================
  // bulkReject
  // =========================================================================
  describe("bulkReject", () => {
    it("rejects multiple and queues search jobs", async () => {
      const t1 = seedTrack(db, "Track 1", "A");
      const t2 = seedTrack(db, "Track 2", "B");
      const t3 = seedTrack(db, "Track 3", "C");
      seedPlaylist(db, "Test PL", [t1, t2, t3]);

      const m1 = seedMatch(db, t1, "lex-1", "pending");
      const m2 = seedMatch(db, t2, "lex-2", "pending");
      const m3 = seedMatch(db, t3, "lex-3", "pending");

      const result = await svc.bulkReject([m1, m2, m3]);
      expect(result.rejected).toBe(3);
      expect(result.downloadsQueued).toBe(3);

      const jobs = db.select().from(schema.jobs).where(eq(schema.jobs.type, "search")).all();
      expect(jobs).toHaveLength(3);
    });

    it("skips invalid IDs", async () => {
      const t1 = seedTrack(db, "Track 1", "A");
      const m1 = seedMatch(db, t1, "lex-1", "pending");

      const result = await svc.bulkReject([m1, "invalid-id"]);
      expect(result.rejected).toBe(1);
      expect(result.downloadsQueued).toBe(1);
    });

    it("returns zeros for empty array", async () => {
      const result = await svc.bulkReject([]);
      expect(result.rejected).toBe(0);
      expect(result.downloadsQueued).toBe(0);
    });
  });

  // =========================================================================
  // rescorePendingLexiconMatches (bg63)
  // =========================================================================
  describe("rescorePendingLexiconMatches", () => {
    it("auto-rejects a pending match that no longer qualifies, keeping the original method", async () => {
      const svc2 = ReviewService.fromDb(RESCORE_CONFIG, db);
      const trackId = seedTrack(db, "I'm Yours", "Miami Funk Machine");
      seedPlaylist(db, "Test PL", [trackId]);
      const matchId = seedMatch(db, trackId, "lex-1", "pending");

      const result = await svc2.rescorePendingLexiconMatches(
        new Map([["lex-1", { title: "I'm Yours", artist: "Angus & Julia Stone" }]]),
      );

      expect(result).toEqual({ checked: 1, rejected: 1 });

      const match = await db.query.matches.findFirst({ where: eq(schema.matches.id, matchId) });
      expect(match!.status).toBe("rejected");
      expect(match!.method).toBe("fuzzy"); // unchanged — not a manual decision

      const labels = db.select().from(schema.matchLabels).all();
      expect(labels).toHaveLength(1);
      expect(labels[0].label).toBe("false_positive");

      // A search job should be auto-queued (bg66) — release to normal download search
      const jobs = db.select().from(schema.jobs).where(eq(schema.jobs.type, "search")).all();
      expect(jobs).toHaveLength(1);
      expect(JSON.parse(jobs[0].payload!).trackId).toBe(trackId);
    });

    it("leaves a pending match untouched when it still qualifies", async () => {
      const svc2 = ReviewService.fromDb(RESCORE_CONFIG, db);
      const trackId = seedTrack(db, "Song", "Real Artist");
      const matchId = seedMatch(db, trackId, "lex-2", "pending");

      const result = await svc2.rescorePendingLexiconMatches(
        new Map([["lex-2", { title: "Song", artist: "Real Artist", durationMs: 200_000 }]]),
      );

      expect(result).toEqual({ checked: 1, rejected: 0 });

      const match = await db.query.matches.findFirst({ where: eq(schema.matches.id, matchId) });
      expect(match!.status).toBe("pending");

      const jobs = db.select().from(schema.jobs).all();
      expect(jobs).toHaveLength(0);
    });

    it("auto-rejects a near-miss whose title does not clear the floor (bg76)", async () => {
      const svc2 = ReviewService.fromDb(RESCORE_CONFIG, db);
      // The Aug-05 flood shape: different song, blank-artist Lexicon target,
      // near-identical duration dragging the weighted sum into the band.
      const trackId = seedTrack(db, "Sparrow", "Tom Odell");
      seedPlaylist(db, "Test PL", [trackId]);
      const matchId = seedMatch(db, trackId, "lex-3", "pending");

      const result = await svc2.rescorePendingLexiconMatches(
        new Map([["lex-3", { title: "Completely Different Song", artist: "", durationMs: 200_000 }]]),
      );

      expect(result).toEqual({ checked: 1, rejected: 1 });
      const match = await db.query.matches.findFirst({ where: eq(schema.matches.id, matchId) });
      expect(match!.status).toBe("rejected");
    });

    it("keeps a near-miss with an exact title match (the genuine rescue case)", async () => {
      const svc2 = ReviewService.fromDb(RESCORE_CONFIG, db);
      // Same title, unknown artist, different-ish duration — a plausible
      // alternate version worth human eyes.
      const trackId = seedTrack(db, "Let's Call The Whole Thing Off", "Ella Fitzgerald");
      const matchId = seedMatch(db, trackId, "lex-4", "pending");

      const result = await svc2.rescorePendingLexiconMatches(
        new Map([["lex-4", { title: "Let's Call The Whole Thing Off", artist: "", durationMs: 150_000 }]]),
      );

      expect(result.checked).toBe(1);
      const match = await db.query.matches.findFirst({ where: eq(schema.matches.id, matchId) });
      expect(match!.status).toBe("pending");
    });

    it("skips pending matches whose target is no longer in the live Lexicon map", async () => {
      const svc2 = ReviewService.fromDb(RESCORE_CONFIG, db);
      const trackId = seedTrack(db, "Song", "Artist");
      const matchId = seedMatch(db, trackId, "lex-dead", "pending");

      const result = await svc2.rescorePendingLexiconMatches(new Map());

      expect(result).toEqual({ checked: 0, rejected: 0 });
      const match = await db.query.matches.findFirst({ where: eq(schema.matches.id, matchId) });
      expect(match!.status).toBe("pending");
    });
  });

  // =========================================================================
  // getStats
  // =========================================================================
  describe("getStats", () => {
    it("returns correct counts", async () => {
      const t1 = seedTrack(db, "T1", "A");
      const t2 = seedTrack(db, "T2", "B");
      const t3 = seedTrack(db, "T3", "C");
      const t4 = seedTrack(db, "T4", "D");
      const t5 = seedTrack(db, "T5", "E");

      seedMatch(db, t1, "lex-1", "pending");
      seedMatch(db, t2, "lex-2", "pending");
      seedMatch(db, t3, "lex-3", "confirmed");
      seedMatch(db, t4, "lex-4", "confirmed");
      seedMatch(db, t5, "lex-5", "rejected");

      const stats = await svc.getStats();
      expect(stats.pending).toBe(2);
      expect(stats.confirmed).toBe(2);
      expect(stats.rejected).toBe(1);
    });

    it("returns zeros for empty table", async () => {
      const stats = await svc.getStats();
      expect(stats.pending).toBe(0);
      expect(stats.confirmed).toBe(0);
      expect(stats.rejected).toBe(0);
    });

    it("filters to spotify-lexicon matches only", async () => {
      const t1 = seedTrack(db, "T1", "A");
      seedMatch(db, t1, "lex-1", "pending");

      // Manually insert a non-spotify match
      db.insert(schema.matches)
        .values({
          id: crypto.randomUUID(),
          sourceType: "soulseek",
          sourceId: "slsk-1",
          targetType: "lexicon",
          targetId: "lex-x",
          score: 0.9,
          confidence: "high",
          method: "fuzzy",
          status: "pending",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();

      const stats = await svc.getStats();
      expect(stats.pending).toBe(1); // Only the spotify one
    });
  });
});
