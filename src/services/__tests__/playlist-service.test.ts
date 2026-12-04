import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const shutdown = vi.hoisted(() => ({ requested: false }));
vi.mock("../../utils/shutdown.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/shutdown.js")>()),
  isShutdownRequested: () => shutdown.requested,
}));
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";
import { PlaylistService } from "../playlist-service.js";
import type { TrackStatus } from "../playlist-service.js";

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

/** Insert a track directly and return its id. */
function insertTrack(
  db: ReturnType<typeof drizzle<typeof schema>>,
  data: {
    title: string;
    artist: string;
    spotifyId?: string;
    album?: string;
    durationMs?: number;
    spotifyUri?: string;
    isrc?: string;
  },
): string {
  const id = crypto.randomUUID();
  const now = Date.now();
  db.insert(schema.tracks)
    .values({
      id,
      spotifyId: data.spotifyId ?? `sp-${id.slice(0, 8)}`,
      title: data.title,
      artist: data.artist,
      album: data.album ?? null,
      durationMs: data.durationMs ?? 200_000,
      spotifyUri: data.spotifyUri ?? null,
      isrc: data.isrc ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

// ===========================================================================
// Tests
// ===========================================================================

describe("PlaylistService", () => {
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let sqlite: InstanceType<typeof Database>;
  let svc: PlaylistService;

  beforeEach(() => {
    const result = createTestDb();
    db = result.db;
    sqlite = result.sqlite;
    svc = PlaylistService.fromDb(db);
  });

  afterEach(() => {
    sqlite.close();
  });

  function seedDownload(
    trackId: string,
    playlistId: string,
    status: "pending" | "downloading" | "done" | "failed" | "wishlisted",
  ): string {
    const id = crypto.randomUUID();
    db.insert(schema.downloads)
      .values({ id, trackId, playlistId, status, origin: "not_found", createdAt: Date.now() })
      .run();
    return id;
  }
  const downloadOf = (id: string) =>
    db.select().from(schema.downloads).where(eq(schema.downloads.id, id)).get();

  // -------------------------------------------------------------------------
  // getPlaylists
  // -------------------------------------------------------------------------
  describe("getPlaylists", () => {
    it("returns all playlists", () => {
      svc.upsertPlaylist({ spotifyId: "sp-1", name: "Playlist A" });
      svc.upsertPlaylist({ spotifyId: "sp-2", name: "Playlist B" });

      const all = svc.getPlaylists();
      expect(all).toHaveLength(2);
      const names = all.map((p) => p.name).sort();
      expect(names).toEqual(["Playlist A", "Playlist B"]);
    });
  });

  // -------------------------------------------------------------------------
  // getPlaylist
  // -------------------------------------------------------------------------
  describe("getPlaylist", () => {
    it("finds by local id", () => {
      const inserted = svc.upsertPlaylist({ spotifyId: "sp-1", name: "By ID" });
      const found = svc.getPlaylist(inserted.id);
      expect(found).not.toBeNull();
      expect(found!.name).toBe("By ID");
    });

    it("finds by spotifyId", () => {
      svc.upsertPlaylist({ spotifyId: "sp-find-me", name: "By Spotify" });
      const found = svc.getPlaylist("sp-find-me");
      expect(found).not.toBeNull();
      expect(found!.name).toBe("By Spotify");
    });

    it("finds by name", () => {
      svc.upsertPlaylist({ spotifyId: "sp-x", name: "Unique Name" });
      const found = svc.getPlaylist("Unique Name");
      expect(found).not.toBeNull();
      expect(found!.spotifyId).toBe("sp-x");
    });

    it("returns null for unknown identifier", () => {
      expect(svc.getPlaylist("does-not-exist")).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // upsertPlaylist
  // -------------------------------------------------------------------------
  describe("upsertPlaylist", () => {
    it("inserts a new playlist", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-new", name: "New" });
      expect(pl.id).toBeDefined();
      expect(pl.name).toBe("New");
      expect(pl.spotifyId).toBe("sp-new");
    });

    it("updates an existing playlist on conflict", () => {
      svc.upsertPlaylist({ spotifyId: "sp-dup", name: "Original" });
      const updated = svc.upsertPlaylist({
        spotifyId: "sp-dup",
        name: "Updated",
        description: "new desc",
      });

      expect(updated.name).toBe("Updated");
      expect(updated.description).toBe("new desc");

      // Only one playlist should exist
      expect(svc.getPlaylists()).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // upsertTrack
  // -------------------------------------------------------------------------
  describe("upsertTrack", () => {
    it("inserts a new track", () => {
      const t = svc.upsertTrack({
        spotifyId: "sp-t1",
        title: "Song",
        artist: "Artist",
        durationMs: 180_000,
      });
      expect(t.id).toBeDefined();
      expect(t.title).toBe("Song");
    });

    it("updates an existing track on conflict", () => {
      svc.upsertTrack({
        spotifyId: "sp-t1",
        title: "Original Title",
        artist: "Artist",
        durationMs: 180_000,
      });
      const updated = svc.upsertTrack({
        spotifyId: "sp-t1",
        title: "Updated Title",
        artist: "Artist",
        durationMs: 180_000,
        album: "The Album",
      });

      expect(updated.title).toBe("Updated Title");
      expect(updated.album).toBe("The Album");
    });
  });

  // -------------------------------------------------------------------------
  // setPlaylistTracks
  // -------------------------------------------------------------------------
  describe("setPlaylistTracks", () => {
    it("replaces tracks and maintains positions", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-pt", name: "PT" });
      const t1 = insertTrack(db, { title: "A", artist: "X" });
      const t2 = insertTrack(db, { title: "B", artist: "Y" });
      const t3 = insertTrack(db, { title: "C", artist: "Z" });

      // Set initial tracks
      svc.setPlaylistTracks(pl.id, [t1, t2]);
      expect(svc.getPlaylistTracks(pl.id)).toHaveLength(2);

      // Replace with different set
      svc.setPlaylistTracks(pl.id, [t3, t1]);
      const result = svc.getPlaylistTracks(pl.id);
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe(t3);
      expect(result[0].position).toBe(0);
      expect(result[1].id).toBe(t1);
      expect(result[1].position).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // getPlaylistTracks
  // -------------------------------------------------------------------------
  describe("getPlaylistTracks", () => {
    it("returns tracks ordered by position", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-order", name: "Order" });
      const t1 = insertTrack(db, { title: "First", artist: "A" });
      const t2 = insertTrack(db, { title: "Second", artist: "B" });
      const t3 = insertTrack(db, { title: "Third", artist: "C" });

      svc.setPlaylistTracks(pl.id, [t3, t1, t2]);

      const result = svc.getPlaylistTracks(pl.id);
      expect(result).toHaveLength(3);
      expect(result[0].title).toBe("Third");
      expect(result[1].title).toBe("First");
      expect(result[2].title).toBe("Second");
      expect(result[0].position).toBe(0);
      expect(result[1].position).toBe(1);
      expect(result[2].position).toBe(2);
    });
  });

  // -------------------------------------------------------------------------
  // bulkRename
  // -------------------------------------------------------------------------
  describe("bulkRename", () => {
    it("renames matching playlists", () => {
      svc.upsertPlaylist({ spotifyId: "sp-a", name: "WIP - A" });
      svc.upsertPlaylist({ spotifyId: "sp-b", name: "WIP - B" });
      svc.upsertPlaylist({ spotifyId: "sp-c", name: "Final C" });

      const results = svc.bulkRename(/^WIP - /, "");
      expect(results).toHaveLength(2);
      expect(results.map((r) => r.newName).sort()).toEqual(["A", "B"]);

      // Verify DB updated
      expect(svc.getPlaylist("sp-a")!.name).toBe("A");
      expect(svc.getPlaylist("sp-b")!.name).toBe("B");
      expect(svc.getPlaylist("sp-c")!.name).toBe("Final C");
    });

    it("dryRun does not persist", () => {
      svc.upsertPlaylist({ spotifyId: "sp-dry", name: "WIP - Dry" });

      const results = svc.bulkRename(/^WIP - /, "", { dryRun: true });
      expect(results).toHaveLength(1);
      expect(results[0].newName).toBe("Dry");

      // DB unchanged
      expect(svc.getPlaylist("sp-dry")!.name).toBe("WIP - Dry");
    });

    it("accepts string pattern", () => {
      svc.upsertPlaylist({ spotifyId: "sp-str", name: "WIP done" });

      const results = svc.bulkRename("WIP", "DONE");
      expect(results).toHaveLength(1);
      expect(results[0].newName).toBe("DONE done");
    });

    it("returns empty for no matches", () => {
      svc.upsertPlaylist({ spotifyId: "sp-none", name: "Hello" });
      expect(svc.bulkRename(/^ZZZZZ/, "X")).toEqual([]);
    });

    it("global flag replaces all occurrences", () => {
      svc.upsertPlaylist({ spotifyId: "sp-g", name: "a/b/a" });

      const results = svc.bulkRename(/a/g, "x");
      expect(results).toHaveLength(1);
      expect(results[0].newName).toBe("x/b/x");
    });
  });

  // -------------------------------------------------------------------------
  // updateMetadata
  // -------------------------------------------------------------------------
  describe("updateMetadata", () => {
    it("updates tags only", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-meta", name: "Meta" });
      svc.updateMetadata(pl.id, { tags: '["Techno"]' });

      const updated = svc.getPlaylist(pl.id)!;
      expect(updated.tags).toBe('["Techno"]');
      expect(updated.notes).toBeNull();
    });

    it("updates notes only", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-notes", name: "Notes" });
      svc.updateMetadata(pl.id, { notes: "Great set" });

      const updated = svc.getPlaylist(pl.id)!;
      expect(updated.notes).toBe("Great set");
    });

    it("updates pinned", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-pin", name: "Pin" });
      svc.updateMetadata(pl.id, { pinned: 1 });

      expect(svc.getPlaylist(pl.id)!.pinned).toBe(1);
    });

    it("updates multiple fields at once", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-multi", name: "Multi" });
      svc.updateMetadata(pl.id, {
        tags: '["House"]',
        notes: "Club mix",
        pinned: 1,
      });

      const updated = svc.getPlaylist(pl.id)!;
      expect(updated.tags).toBe('["House"]');
      expect(updated.notes).toBe("Club mix");
      expect(updated.pinned).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // composeDescription
  // -------------------------------------------------------------------------
  describe("composeDescription", () => {
    it("serializes tags and notes", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-desc", name: "Desc" });
      svc.updateMetadata(pl.id, {
        tags: '["Techno","Dark"]',
        notes: "Late night vibes",
      });

      const desc = svc.composeDescription(pl.id);
      expect(desc).toBe("Late night vibes\n\nTags: Techno, Dark");
    });

    it("handles notes only", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-nonly", name: "NOnly" });
      svc.updateMetadata(pl.id, { notes: "Just notes" });

      expect(svc.composeDescription(pl.id)).toBe("Just notes");
    });

    it("handles tags only", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-tonly", name: "TOnly" });
      svc.updateMetadata(pl.id, { tags: '["House","Minimal"]' });

      expect(svc.composeDescription(pl.id)).toBe("Tags: House, Minimal");
    });

    it("throws for missing playlist", () => {
      expect(() => svc.composeDescription("nonexistent")).toThrow(
        "Playlist not found: nonexistent",
      );
    });
  });

  // -------------------------------------------------------------------------
  // removePlaylist
  // -------------------------------------------------------------------------
  describe("removePlaylist", () => {
    it("deletes playlist and junction entries", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-rm", name: "Remove Me" });
      const t1 = insertTrack(db, { title: "T", artist: "A" });
      svc.setPlaylistTracks(pl.id, [t1]);

      // Verify data exists
      expect(svc.getPlaylist(pl.id)).not.toBeNull();
      expect(svc.getPlaylistTracks(pl.id)).toHaveLength(1);

      svc.removePlaylist(pl.id);

      expect(svc.getPlaylist(pl.id)).toBeNull();
      expect(svc.getPlaylistTracks(pl.id)).toHaveLength(0);

      // Track itself should still exist (only junction + playlist removed)
      const allTracks = db.select().from(schema.tracks).all();
      expect(allTracks.find((t) => t.id === t1)).toBeDefined();
    });
  });

  // v5af: jobs for a removed playlist fetched the file from Soulseek and then
  // failed on the downloads foreign key, re-queued every hour.
  describe("removePlaylist pending jobs and atomicity (v5af)", () => {
    function seedPlJob(
      playlistId: string,
      type: "search" | "download",
      status: "queued" | "running" | "done" | "failed",
    ): string {
      const id = crypto.randomUUID();
      db.insert(schema.jobs)
        .values({
          id,
          type,
          status,
          priority: 0,
          payload: JSON.stringify({ trackId: "t1", playlistId }),
          createdAt: Date.now(),
        })
        .run();
      return id;
    }
    const jobIds = () => db.select().from(schema.jobs).all().map((j) => j.id).sort();

    it("deletes its queued and failed search/download jobs, keeps the rest", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-jobs", name: "Gone" });
      const other = svc.upsertPlaylist({ spotifyId: "sp-other", name: "Other" });
      seedPlJob(pl.id, "search", "queued");
      seedPlJob(pl.id, "download", "failed");
      const running = seedPlJob(pl.id, "download", "running");
      const done = seedPlJob(pl.id, "search", "done");
      const othersQueued = seedPlJob(other.id, "download", "queued");

      svc.removePlaylist(pl.id);

      expect(jobIds()).toEqual([running, done, othersQueued].sort());
    });

    // Forces the playlist delete to fail, to check nothing else is applied
    function failPlaylistDeletes() {
      sqlite.exec(
        "CREATE TRIGGER fail_pl_delete BEFORE DELETE ON playlists BEGIN SELECT RAISE(ABORT, 'forced failure'); END;",
      );
    }

    it("changes nothing when the playlist delete fails", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-fk", name: "Has downloads" });
      const t1 = insertTrack(db, { title: "T", artist: "A" });
      svc.setPlaylistTracks(pl.id, [t1]);
      const dl = seedDownload(t1, pl.id, "wishlisted");
      const queued = seedPlJob(pl.id, "search", "queued");
      failPlaylistDeletes();

      expect(() => svc.removePlaylist(pl.id)).toThrow(/forced failure/);

      expect(svc.getPlaylist(pl.id)).not.toBeNull();
      expect(svc.getPlaylistTracks(pl.id)).toHaveLength(1);
      expect(jobIds()).toEqual([queued]);
      expect(downloadOf(dl)).toMatchObject({ playlistId: pl.id, status: "wishlisted" });
    });

    it("merge with deleteSources drops the sources' pending jobs", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-mt", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-ms", name: "Source" });
      const t1 = insertTrack(db, { title: "T1", artist: "A" });
      svc.setPlaylistTracks(source.id, [t1]);
      seedPlJob(source.id, "download", "failed");
      const targetJob = seedPlJob(target.id, "search", "queued");

      svc.mergePlaylists(target.id, [source.id], { deleteSources: true });

      expect(jobIds()).toEqual([targetJob]);
      expect(svc.getPlaylistTracks(target.id)).toHaveLength(1);
    });

    it("merge leaves the target untouched when a source can't be deleted", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-mt2", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-ms2", name: "Source" });
      const t1 = insertTrack(db, { title: "T1", artist: "A" });
      const t2 = insertTrack(db, { title: "T2", artist: "B" });
      svc.setPlaylistTracks(target.id, [t1]);
      svc.setPlaylistTracks(source.id, [t2]);
      const dl = seedDownload(t2, source.id, "wishlisted");
      failPlaylistDeletes();

      expect(() => svc.mergePlaylists(target.id, [source.id], { deleteSources: true })).toThrow(/forced failure/);

      expect(svc.getPlaylistTracks(target.id)).toHaveLength(1);
      expect(svc.getPlaylistTracks(source.id)).toHaveLength(1);
      expect(downloadOf(dl)).toMatchObject({ playlistId: source.id });
    });

    it("a failed merge into a new playlist leaves no playlist behind", () => {
      const source = svc.upsertPlaylist({ spotifyId: "sp-ms3", name: "Source" });
      const t1 = insertTrack(db, { title: "T1", artist: "A" });
      svc.setPlaylistTracks(source.id, [t1]);
      failPlaylistDeletes();

      expect(() => svc.mergeIntoNewPlaylist("Merged", [source.id], { deleteSources: true })).toThrow(/forced failure/);

      const names = db.select().from(schema.playlists).all().map((p) => p.name);
      expect(names).toEqual(["Source"]);
    });
  });

  // iis4: downloads and sync_log rows reference playlists.id without ON
  // DELETE, so deleting a playlist they pointed at failed on the foreign key.
  describe("deleting a playlist with downloads and sync_log rows (iis4)", () => {
    function setup() {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-del", name: "Gone" });
      const t = ["T1", "T2", "T3", "T4", "T5"].map((title) => insertTrack(db, { title, artist: "A" }));
      svc.setPlaylistTracks(pl.id, t);
      return { pl, t };
    }

    it("removePlaylist keeps done and in-flight downloads, detached", () => {
      const { pl, t } = setup();
      const done = seedDownload(t[0], pl.id, "done");
      const inFlight = seedDownload(t[1], pl.id, "downloading");
      db.insert(schema.syncLog).values({ id: crypto.randomUUID(), playlistId: pl.id, action: "sync", createdAt: Date.now() }).run();

      svc.removePlaylist(pl.id);

      expect(svc.getPlaylist(pl.id)).toBeNull();
      expect(downloadOf(done)).toMatchObject({ status: "done", playlistId: null });
      expect(downloadOf(inFlight)).toMatchObject({ status: "downloading", playlistId: null });
      expect(db.select().from(schema.syncLog).all()).toEqual([expect.objectContaining({ playlistId: null })]);
    });

    it("removePlaylist drops downloads not yet acquired, so they stop retrying", () => {
      const { pl, t } = setup();
      const other = svc.upsertPlaylist({ spotifyId: "sp-keep", name: "Other" });
      const wishlisted = seedDownload(t[0], pl.id, "wishlisted");
      const failed = seedDownload(t[1], pl.id, "failed");
      const pending = seedDownload(t[2], pl.id, "pending");
      const othersWishlisted = seedDownload(t[0], other.id, "wishlisted");

      svc.removePlaylist(pl.id);

      expect(downloadOf(wishlisted)).toBeUndefined();
      expect(downloadOf(failed)).toBeUndefined();
      expect(downloadOf(pending)).toBeUndefined();
      expect(downloadOf(othersWishlisted)).toMatchObject({ playlistId: other.id, status: "wishlisted" });
    });

    it("merge moves the sources' pending downloads to the target", () => {
      const { pl: source, t } = setup();
      const target = svc.upsertPlaylist({ spotifyId: "sp-tgt", name: "Target" });
      const wishlisted = seedDownload(t[0], source.id, "wishlisted");
      const failed = seedDownload(t[1], source.id, "failed");
      const done = seedDownload(t[2], source.id, "done");

      svc.mergePlaylists(target.id, [source.id], { deleteSources: true });

      expect(svc.getPlaylist(source.id)).toBeNull();
      expect(svc.getPlaylistTracks(target.id)).toHaveLength(5);
      expect(downloadOf(wishlisted)).toMatchObject({ playlistId: target.id, status: "wishlisted" });
      expect(downloadOf(failed)).toMatchObject({ playlistId: target.id, status: "failed" });
      expect(downloadOf(done)).toMatchObject({ playlistId: null, status: "done" });
    });

    it("merge drops a source download when the target already has one for that track", () => {
      const { pl: source, t } = setup();
      const target = svc.upsertPlaylist({ spotifyId: "sp-tgt2", name: "Target" });
      const targetDone = seedDownload(t[0], target.id, "done");
      const sourceWishlisted = seedDownload(t[0], source.id, "wishlisted");

      svc.mergePlaylists(target.id, [source.id], { deleteSources: true });

      expect(downloadOf(sourceWishlisted)).toBeUndefined();
      expect(downloadOf(targetDone)).toMatchObject({ playlistId: target.id, status: "done" });
      const targetRows = db.select().from(schema.downloads).all().filter((d) => d.playlistId === target.id);
      expect(targetRows).toHaveLength(1);
    });

    it("merge without deleteSources leaves the sources' downloads alone", () => {
      const { pl: source, t } = setup();
      const target = svc.upsertPlaylist({ spotifyId: "sp-tgt3", name: "Target" });
      const wishlisted = seedDownload(t[0], source.id, "wishlisted");

      svc.mergePlaylists(target.id, [source.id]);

      expect(downloadOf(wishlisted)).toMatchObject({ playlistId: source.id });
    });

    it("mergeIntoNewPlaylist creates the target and moves pending downloads to it", () => {
      const { pl: source, t } = setup();
      const wishlisted = seedDownload(t[0], source.id, "wishlisted");

      const result = svc.mergeIntoNewPlaylist("Merged", [source.id], { deleteSources: true });

      expect(result).toMatchObject({ added: 5, duplicates: 0, sourcesDeleted: 1 });
      expect(svc.getPlaylist(result.targetId)).toMatchObject({ name: "Merged", source: "local" });
      expect(svc.getPlaylistTracks(result.targetId)).toHaveLength(5);
      expect(downloadOf(wishlisted)).toMatchObject({ playlistId: result.targetId });
    });

    // ae52: a track another playlist still has stays wanted there
    function seedTrackJob(trackId: string, playlistId: string, status: "queued" | "failed" = "queued"): string {
      const id = crypto.randomUUID();
      db.insert(schema.jobs)
        .values({ id, type: "search", status, priority: 0, payload: JSON.stringify({ trackId, playlistId }), createdAt: Date.now() })
        .run();
      return id;
    }
    const jobOf = (id: string) => db.select().from(schema.jobs).all().find((j) => j.id === id);

    it("removePlaylist moves a pending download and its jobs to another playlist that has the track", () => {
      const { pl, t } = setup();
      const other = svc.upsertPlaylist({ spotifyId: "sp-has", name: "Has it" });
      svc.setPlaylistTracks(other.id, [t[0]]);
      const wishlisted = seedDownload(t[0], pl.id, "wishlisted");
      const job = seedTrackJob(t[0], pl.id, "failed");
      const notElsewhere = seedDownload(t[1], pl.id, "wishlisted");
      const notElsewhereJob = seedTrackJob(t[1], pl.id);

      svc.removePlaylist(pl.id);

      expect(downloadOf(wishlisted)).toMatchObject({ playlistId: other.id, status: "wishlisted" });
      expect(JSON.parse(jobOf(job)!.payload!)).toEqual({ trackId: t[0], playlistId: other.id });
      expect(downloadOf(notElsewhere)).toBeUndefined();
      expect(jobOf(notElsewhereJob)).toBeUndefined();
    });

    it("removePlaylist drops a pending download another playlist with the track already has a row for", () => {
      const { pl, t } = setup();
      const a = svc.upsertPlaylist({ spotifyId: "sp-a", name: "A" });
      const b = svc.upsertPlaylist({ spotifyId: "sp-b", name: "B" });
      svc.setPlaylistTracks(a.id, [t[0]]);
      svc.setPlaylistTracks(b.id, [t[0]]);
      const bDone = seedDownload(t[0], b.id, "done");
      const wishlisted = seedDownload(t[0], pl.id, "wishlisted");

      svc.removePlaylist(pl.id);

      expect(downloadOf(wishlisted)).toBeUndefined();
      const rows = db.select().from(schema.downloads).all();
      expect(rows).toEqual([expect.objectContaining({ id: bDone, playlistId: b.id, status: "done" })]);
    });

    it("removePlaylist picks the first playlist by name when several have the track", () => {
      const { pl, t } = setup();
      const zed = svc.upsertPlaylist({ spotifyId: "sp-z", name: "Zed" });
      const alpha = svc.upsertPlaylist({ spotifyId: "sp-al", name: "Alpha" });
      svc.setPlaylistTracks(zed.id, [t[0]]);
      svc.setPlaylistTracks(alpha.id, [t[0]]);
      const failed = seedDownload(t[0], pl.id, "failed");

      svc.removePlaylist(pl.id);

      expect(downloadOf(failed)).toMatchObject({ playlistId: alpha.id, status: "failed" });
    });

    it("merge moves a source's queued job along with its pending download", () => {
      const { pl: source, t } = setup();
      const target = svc.upsertPlaylist({ spotifyId: "sp-tgt4", name: "Target" });
      const wishlisted = seedDownload(t[0], source.id, "wishlisted");
      const job = seedTrackJob(t[0], source.id);

      svc.mergePlaylists(target.id, [source.id], { deleteSources: true });

      expect(downloadOf(wishlisted)).toMatchObject({ playlistId: target.id });
      expect(JSON.parse(jobOf(job)!.payload!)).toEqual({ trackId: t[0], playlistId: target.id });
    });
  });

  // ae52: playlists deleted on Spotify are removed from the full-list sync
  describe("syncPlaylistsFromApi with playlists deleted on Spotify (ae52)", () => {
    afterEach(() => {
      shutdown.requested = false;
    });
    const api = (id: string, name = id) => ({
      id,
      name,
      snapshotId: "s1",
      trackCount: 0,
      uri: `spotify:playlist:${id}`,
      ownerId: "me",
      ownerName: "Me",
    });
    /** n linked Spotify playlists, all still on Spotify in `apiList`. */
    function seedLinked(n: number) {
      const ids = Array.from({ length: n }, (_, i) => `sp-${i}`);
      for (const id of ids) svc.upsertPlaylist({ spotifyId: id, name: id });
      return ids.map((id) => api(id));
    }

    it("removes a deleted playlist's local copy like a delete, keeping its done downloads", () => {
      const apiList = seedLinked(10);
      const gone = svc.upsertPlaylist({ spotifyId: "sp-gone", name: "Gone" });
      const t1 = insertTrack(db, { title: "T1", artist: "A" });
      svc.setPlaylistTracks(gone.id, [t1]);
      const done = seedDownload(t1, gone.id, "done");
      const wishlisted = seedDownload(insertTrack(db, { title: "T2", artist: "B" }), gone.id, "wishlisted");

      const result = svc.syncPlaylistsFromApi(apiList, "me");

      expect(result).toMatchObject({ removed: ["Gone"], unlinked: [], removalRefused: 0 });
      expect(svc.getPlaylist(gone.id)).toBeNull();
      expect(downloadOf(done)).toMatchObject({ status: "done", playlistId: null });
      expect(downloadOf(wishlisted)).toBeUndefined();
      expect(svc.getPlaylists()).toHaveLength(10);
    });

    it("keeps a local playlist pushed to Spotify, dropping only its Spotify link", () => {
      const apiList = seedLinked(10);
      const local = svc.createLocalPlaylist("Mine");
      db.update(schema.playlists).set({ spotifyId: "sp-pushed", snapshotId: "x" }).where(eq(schema.playlists.id, local.id)).run();
      const t1 = insertTrack(db, { title: "T1", artist: "A" });
      svc.setPlaylistTracks(local.id, [t1]);

      const result = svc.syncPlaylistsFromApi(apiList, "me");

      expect(result).toMatchObject({ removed: [], unlinked: ["Mine"] });
      expect(svc.getPlaylist(local.id)).toMatchObject({ name: "Mine", spotifyId: null, snapshotId: null });
      expect(svc.getPlaylistTracks(local.id)).toHaveLength(1);
    });

    it("leaves local-only playlists alone", () => {
      const apiList = seedLinked(10);
      const local = svc.createLocalPlaylist("Never pushed");

      const result = svc.syncPlaylistsFromApi(apiList, "me");

      expect(result).toMatchObject({ removed: [], unlinked: [], removalRefused: 0 });
      expect(svc.getPlaylist(local.id)).not.toBeNull();
    });

    it("removes nothing when more than a tenth of the linked playlists are missing", () => {
      const apiList = seedLinked(10);
      svc.upsertPlaylist({ spotifyId: "sp-gone1", name: "Gone 1" });
      svc.upsertPlaylist({ spotifyId: "sp-gone2", name: "Gone 2" });

      const result = svc.syncPlaylistsFromApi(apiList, "me");

      expect(result).toMatchObject({ removed: [], unlinked: [], removalRefused: 2 });
      expect(svc.getPlaylists()).toHaveLength(12);
    });

    it("removes nothing when Spotify returns no playlists", () => {
      seedLinked(3);

      const result = svc.syncPlaylistsFromApi([], "me");

      expect(result).toMatchObject({ removed: [], removalRefused: 3 });
      expect(svc.getPlaylists()).toHaveLength(3);
    });

    it("removes nothing when the sync is interrupted by a shutdown", () => {
      const apiList = seedLinked(10);
      svc.upsertPlaylist({ spotifyId: "sp-gone", name: "Gone" });
      shutdown.requested = true;

      const result = svc.syncPlaylistsFromApi(apiList, "me");

      expect(result).toMatchObject({ removed: [], removalRefused: 0 });
      expect(svc.getPlaylists()).toHaveLength(11);
    });
  });

  // -------------------------------------------------------------------------
  // renamePlaylist
  // -------------------------------------------------------------------------
  describe("renamePlaylist", () => {
    it("updates the playlist name", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-rn", name: "Old Name" });

      svc.renamePlaylist(pl.id, "New Name");

      const updated = svc.getPlaylist(pl.id);
      expect(updated).not.toBeNull();
      expect(updated!.name).toBe("New Name");
    });
  });

  // -------------------------------------------------------------------------
  // deriveTrackStatus (private, tested via getPlaylistTracks with enriched)
  // -------------------------------------------------------------------------
  describe("deriveTrackStatus", () => {
    function seedMatch(
      trackId: string,
      status: "pending" | "confirmed" | "rejected",
    ): void {
      const now = Date.now();
      db.insert(schema.matches)
        .values({
          id: crypto.randomUUID(),
          sourceType: "spotify",
          sourceId: trackId,
          targetType: "lexicon",
          targetId: `lex-${crypto.randomUUID().slice(0, 8)}`,
          score: 0.95,
          confidence: "high",
          method: "fuzzy",
          status,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }

    function seedDownload(
      trackId: string,
      status: "pending" | "searching" | "downloading" | "validating" | "moving" | "done" | "failed" | "wishlisted",
    ): void {
      const now = Date.now();
      db.insert(schema.downloads)
        .values({
          id: crypto.randomUUID(),
          trackId,
          status,
          origin: "not_found",
          createdAt: now,
        })
        .run();
    }

    function seedJob(
      trackId: string,
      status: "queued" | "running" | "done" | "failed",
    ): void {
      const now = Date.now();
      db.insert(schema.jobs)
        .values({
          id: crypto.randomUUID(),
          type: "search",
          status,
          priority: 0,
          payload: JSON.stringify({ trackId }),
          createdAt: now,
        })
        .run();
    }

    function getTrackStatus(trackId: string): TrackStatus {
      const pl = svc.upsertPlaylist({ spotifyId: `sp-status-${trackId.slice(0, 8)}`, name: `Status ${trackId.slice(0, 8)}` });
      svc.setPlaylistTracks(pl.id, [trackId]);
      const rows = svc.getPlaylistTracks(pl.id, { enriched: true });
      return rows[0].trackStatus!;
    }

    it('returns "in_lexicon" for confirmed match', () => {
      const trackId = insertTrack(db, { title: "Confirmed", artist: "Artist" });
      seedMatch(trackId, "confirmed");
      expect(getTrackStatus(trackId)).toBe("in_lexicon");
    });

    it('returns "pending_review" for pending match', () => {
      const trackId = insertTrack(db, { title: "Pending", artist: "Artist" });
      seedMatch(trackId, "pending");
      expect(getTrackStatus(trackId)).toBe("pending_review");
    });

    it('returns "downloading" for active download', () => {
      const trackId = insertTrack(db, { title: "Downloading", artist: "Artist" });
      seedDownload(trackId, "downloading");
      expect(getTrackStatus(trackId)).toBe("downloading");
    });

    it('returns "downloading" for pending download', () => {
      const trackId = insertTrack(db, { title: "DlPending", artist: "Artist" });
      seedDownload(trackId, "pending");
      expect(getTrackStatus(trackId)).toBe("downloading");
    });

    it('returns "downloading" for searching download', () => {
      const trackId = insertTrack(db, { title: "Searching", artist: "Artist" });
      seedDownload(trackId, "searching");
      expect(getTrackStatus(trackId)).toBe("downloading");
    });

    it('returns "downloading" for validating download', () => {
      const trackId = insertTrack(db, { title: "Validating", artist: "Artist" });
      seedDownload(trackId, "validating");
      expect(getTrackStatus(trackId)).toBe("downloading");
    });

    it('returns "downloading" for moving download', () => {
      const trackId = insertTrack(db, { title: "Moving", artist: "Artist" });
      seedDownload(trackId, "moving");
      expect(getTrackStatus(trackId)).toBe("downloading");
    });

    it('returns "downloaded" for done download', () => {
      const trackId = insertTrack(db, { title: "Done", artist: "Artist" });
      seedDownload(trackId, "done");
      expect(getTrackStatus(trackId)).toBe("downloaded");
    });

    it('returns "download_failed" for failed download', () => {
      const trackId = insertTrack(db, { title: "Failed", artist: "Artist" });
      seedDownload(trackId, "failed");
      expect(getTrackStatus(trackId)).toBe("download_failed");
    });

    it('returns "wishlisted" for wishlisted download', () => {
      const trackId = insertTrack(db, { title: "Wishlisted", artist: "Artist" });
      seedDownload(trackId, "wishlisted");
      expect(getTrackStatus(trackId)).toBe("wishlisted");
    });

    it('returns "search_failed" for failed search job (no download)', () => {
      const trackId = insertTrack(db, { title: "SearchFail", artist: "Artist" });
      seedJob(trackId, "failed");
      expect(getTrackStatus(trackId)).toBe("search_failed");
    });

    it('returns "not_matched" when no match/download/job exists', () => {
      const trackId = insertTrack(db, { title: "Nothing", artist: "Artist" });
      expect(getTrackStatus(trackId)).toBe("not_matched");
    });

    it("match takes priority over download", () => {
      const trackId = insertTrack(db, { title: "MatchWins", artist: "Artist" });
      seedMatch(trackId, "confirmed");
      seedDownload(trackId, "downloading");
      expect(getTrackStatus(trackId)).toBe("in_lexicon");
    });

    it("rejected match falls through to download status", () => {
      const trackId = insertTrack(db, { title: "Rejected", artist: "Artist" });
      seedMatch(trackId, "rejected");
      seedDownload(trackId, "done");
      expect(getTrackStatus(trackId)).toBe("downloaded");
    });
  });

  // -------------------------------------------------------------------------
  // bulkRename — regex pattern
  // -------------------------------------------------------------------------
  describe("bulkRename (regex)", () => {
    it("renames with capture groups", () => {
      svc.upsertPlaylist({ spotifyId: "sp-cap", name: "2024 - Summer Mix" });
      svc.upsertPlaylist({ spotifyId: "sp-cap2", name: "2023 - Winter Mix" });

      const results = svc.bulkRename(/^(\d{4}) - /, "$1: ");
      expect(results).toHaveLength(2);
      const names = results.map((r) => r.newName).sort();
      expect(names).toEqual(["2023: Winter Mix", "2024: Summer Mix"]);
    });

    it("scopes rename to specific playlist IDs", () => {
      const a = svc.upsertPlaylist({ spotifyId: "sp-scope-a", name: "WIP Alpha" });
      svc.upsertPlaylist({ spotifyId: "sp-scope-b", name: "WIP Beta" });

      const results = svc.bulkRename(/^WIP /, "", { playlistIds: [a.id] });
      expect(results).toHaveLength(1);
      expect(results[0].newName).toBe("Alpha");
      // Beta should be untouched
      expect(svc.getPlaylist("sp-scope-b")!.name).toBe("WIP Beta");
    });
  });

  // -------------------------------------------------------------------------
  // composeDescription (additional edge cases)
  // -------------------------------------------------------------------------
  describe("composeDescription (extra)", () => {
    it("returns empty string when no tags or notes", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-empty-desc", name: "Empty" });
      expect(svc.composeDescription(pl.id)).toBe("");
    });
  });

  // -------------------------------------------------------------------------
  // mergePlaylists
  // -------------------------------------------------------------------------
  describe("mergePlaylists", () => {
    it("adds missing tracks from source to target", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-merge-t", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-merge-s", name: "Source" });

      const t1 = insertTrack(db, { title: "Target Track", artist: "A" });
      const t2 = insertTrack(db, { title: "Source Track", artist: "B" });

      svc.setPlaylistTracks(target.id, [t1]);
      svc.setPlaylistTracks(source.id, [t2]);

      const result = svc.mergePlaylists(target.id, [source.id]);

      expect(result.added).toBe(1);
      expect(result.duplicates).toBe(0);
      expect(result.sourcesDeleted).toBe(0);

      const tracks = svc.getPlaylistTracks(target.id);
      expect(tracks).toHaveLength(2);
      expect(tracks[0].title).toBe("Target Track");
      expect(tracks[1].title).toBe("Source Track");
    });

    it("deduplicates tracks already in target", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-dedup-t", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-dedup-s", name: "Source" });

      const t1 = insertTrack(db, { title: "Shared Track", artist: "A" });
      const t2 = insertTrack(db, { title: "Unique Track", artist: "B" });

      svc.setPlaylistTracks(target.id, [t1]);
      svc.setPlaylistTracks(source.id, [t1, t2]);

      const result = svc.mergePlaylists(target.id, [source.id]);

      expect(result.added).toBe(1);
      expect(result.duplicates).toBe(1);

      const tracks = svc.getPlaylistTracks(target.id);
      expect(tracks).toHaveLength(2);
      expect(tracks[0].title).toBe("Shared Track");
      expect(tracks[1].title).toBe("Unique Track");
    });

    it("deduplicates across multiple sources", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-multi-t", name: "Target" });
      const source1 = svc.upsertPlaylist({ spotifyId: "sp-multi-s1", name: "Source 1" });
      const source2 = svc.upsertPlaylist({ spotifyId: "sp-multi-s2", name: "Source 2" });

      const t1 = insertTrack(db, { title: "Track A", artist: "X" });
      const t2 = insertTrack(db, { title: "Track B", artist: "Y" });
      const t3 = insertTrack(db, { title: "Track C", artist: "Z" });

      svc.setPlaylistTracks(target.id, [t1]);
      svc.setPlaylistTracks(source1.id, [t2, t3]);
      svc.setPlaylistTracks(source2.id, [t1, t2]); // t1 in target, t2 in source1

      const result = svc.mergePlaylists(target.id, [source1.id, source2.id]);

      expect(result.added).toBe(2); // t2 and t3
      expect(result.duplicates).toBe(2); // t1 from source2, t2 from source2

      const tracks = svc.getPlaylistTracks(target.id);
      expect(tracks).toHaveLength(3);
    });

    it("dry run does not modify anything", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-dry-t", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-dry-s", name: "Source" });

      const t1 = insertTrack(db, { title: "Existing", artist: "A" });
      const t2 = insertTrack(db, { title: "New", artist: "B" });

      svc.setPlaylistTracks(target.id, [t1]);
      svc.setPlaylistTracks(source.id, [t2]);

      const result = svc.mergePlaylists(target.id, [source.id], { dryRun: true });

      expect(result.added).toBe(1);
      expect(result.duplicates).toBe(0);

      // Target should be unchanged
      const tracks = svc.getPlaylistTracks(target.id);
      expect(tracks).toHaveLength(1);
      expect(tracks[0].title).toBe("Existing");
    });

    it("dry run with deleteSources reports count but does not delete", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-drydel-t", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-drydel-s", name: "Source" });

      const t1 = insertTrack(db, { title: "A", artist: "X" });
      svc.setPlaylistTracks(source.id, [t1]);

      const result = svc.mergePlaylists(target.id, [source.id], {
        dryRun: true,
        deleteSources: true,
      });

      expect(result.sourcesDeleted).toBe(1);

      // Source playlist should still exist
      expect(svc.getPlaylist(source.id)).not.toBeNull();
    });

    it("throws when merging a playlist into itself", () => {
      const pl = svc.upsertPlaylist({ spotifyId: "sp-self", name: "Self" });
      const t1 = insertTrack(db, { title: "A", artist: "X" });
      svc.setPlaylistTracks(pl.id, [t1]);

      expect(() => svc.mergePlaylists(pl.id, [pl.id])).toThrow(
        "Cannot merge a playlist into itself",
      );
    });

    it("handles empty source playlist", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-empty-src-t", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-empty-src-s", name: "Empty Source" });

      const t1 = insertTrack(db, { title: "Existing", artist: "A" });
      svc.setPlaylistTracks(target.id, [t1]);
      // source has no tracks

      const result = svc.mergePlaylists(target.id, [source.id]);

      expect(result.added).toBe(0);
      expect(result.duplicates).toBe(0);

      const tracks = svc.getPlaylistTracks(target.id);
      expect(tracks).toHaveLength(1);
    });

    it("handles empty target playlist", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-empty-tgt-t", name: "Empty Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-empty-tgt-s", name: "Source" });

      const t1 = insertTrack(db, { title: "Track 1", artist: "A" });
      const t2 = insertTrack(db, { title: "Track 2", artist: "B" });
      // target has no tracks
      svc.setPlaylistTracks(source.id, [t1, t2]);

      const result = svc.mergePlaylists(target.id, [source.id]);

      expect(result.added).toBe(2);
      expect(result.duplicates).toBe(0);

      const tracks = svc.getPlaylistTracks(target.id);
      expect(tracks).toHaveLength(2);
      expect(tracks[0].title).toBe("Track 1");
      expect(tracks[1].title).toBe("Track 2");
    });

    it("deletes source playlists when deleteSources is set", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-delsrc-t", name: "Target" });
      const source1 = svc.upsertPlaylist({ spotifyId: "sp-delsrc-s1", name: "Source 1" });
      const source2 = svc.upsertPlaylist({ spotifyId: "sp-delsrc-s2", name: "Source 2" });

      const t1 = insertTrack(db, { title: "T1", artist: "A" });
      const t2 = insertTrack(db, { title: "T2", artist: "B" });
      const t3 = insertTrack(db, { title: "T3", artist: "C" });

      svc.setPlaylistTracks(target.id, [t1]);
      svc.setPlaylistTracks(source1.id, [t2]);
      svc.setPlaylistTracks(source2.id, [t3]);

      const result = svc.mergePlaylists(target.id, [source1.id, source2.id], {
        deleteSources: true,
      });

      expect(result.sourcesDeleted).toBe(2);

      // Source playlists should be gone
      expect(svc.getPlaylist(source1.id)).toBeNull();
      expect(svc.getPlaylist(source2.id)).toBeNull();

      // Source playlist tracks should be gone
      expect(svc.getPlaylistTracks(source1.id)).toHaveLength(0);
      expect(svc.getPlaylistTracks(source2.id)).toHaveLength(0);

      // Target should have all tracks
      expect(svc.getPlaylistTracks(target.id)).toHaveLength(3);
    });

    it("preserves correct position ordering for new tracks", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-pos-t", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-pos-s", name: "Source" });

      const t1 = insertTrack(db, { title: "First", artist: "A" });
      const t2 = insertTrack(db, { title: "Second", artist: "B" });
      const t3 = insertTrack(db, { title: "Third", artist: "C" });
      const t4 = insertTrack(db, { title: "Fourth", artist: "D" });

      svc.setPlaylistTracks(target.id, [t1, t2]);
      svc.setPlaylistTracks(source.id, [t3, t4]);

      svc.mergePlaylists(target.id, [source.id]);

      const tracks = svc.getPlaylistTracks(target.id);
      expect(tracks).toHaveLength(4);
      expect(tracks[0].position).toBe(0);
      expect(tracks[0].title).toBe("First");
      expect(tracks[1].position).toBe(1);
      expect(tracks[1].title).toBe("Second");
      expect(tracks[2].position).toBe(2);
      expect(tracks[2].title).toBe("Third");
      expect(tracks[3].position).toBe(3);
      expect(tracks[3].title).toBe("Fourth");
    });

    it("does not delete sources when deleteSources is not set", () => {
      const target = svc.upsertPlaylist({ spotifyId: "sp-nodelete-t", name: "Target" });
      const source = svc.upsertPlaylist({ spotifyId: "sp-nodelete-s", name: "Source" });

      const t1 = insertTrack(db, { title: "T1", artist: "A" });
      svc.setPlaylistTracks(source.id, [t1]);

      const result = svc.mergePlaylists(target.id, [source.id]);

      expect(result.sourcesDeleted).toBe(0);
      expect(svc.getPlaylist(source.id)).not.toBeNull();
      expect(svc.getPlaylistTracks(source.id)).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // importTracks
  // -------------------------------------------------------------------------
  describe("importTracks", () => {
    it("creates a playlist and imports tracks", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const result = svc.importTracks("My Import", [
        { title: "Song A", artist: "Artist A" },
        { title: "Song B", artist: "Artist B", album: "Album B" },
      ]);

      expect(result.added).toBe(2);
      expect(result.duplicates).toBe(0);

      const tracks = svc.getPlaylistTracks(result.playlistId);
      expect(tracks).toHaveLength(2);
      expect(tracks[0].title).toBe("Song A");
      expect(tracks[1].title).toBe("Song B");
    });

    it("deduplicates tracks by title+artist within the import", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const result = svc.importTracks("Dupes", [
        { title: "Same Song", artist: "Same Artist" },
        { title: "Same Song", artist: "Same Artist" },
        { title: "Different", artist: "Other" },
      ]);

      expect(result.added).toBe(2);
      expect(result.duplicates).toBe(1);
    });

    it("reuses existing tracks from the database", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      // Pre-insert a track via Spotify upsert
      svc.upsertTrack({
        spotifyId: "sp-123",
        title: "Existing",
        artist: "Artist",
        durationMs: 200_000,
      });

      const result = svc.importTracks("Reuse", [
        { title: "Existing", artist: "Artist" },
        { title: "New One", artist: "New Artist" },
      ]);

      expect(result.added).toBe(2);
      // Both should be in the playlist
      const tracks = svc.getPlaylistTracks(result.playlistId);
      expect(tracks).toHaveLength(2);
    });

    it("handles empty track list", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const result = svc.importTracks("Empty", []);
      expect(result.added).toBe(0);
      expect(result.duplicates).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // findDuplicates / removeDuplicates
  // -------------------------------------------------------------------------
  describe("findDuplicates", () => {
    it("detects duplicates by same spotifyUri", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Test");
      const t1 = insertTrack(db, { title: "Song", artist: "Art", spotifyUri: "spotify:track:abc" });
      const t2 = insertTrack(db, { title: "Song Copy", artist: "Art Copy", spotifyUri: "spotify:track:abc" });
      svc.setPlaylistTracks(pl.id, [t1, t2]);

      const groups = svc.findDuplicates(pl.id);
      expect(groups).toHaveLength(1);
      expect(groups[0].kept.id).toBe(t1);
      expect(groups[0].duplicates).toHaveLength(1);
      expect(groups[0].duplicates[0].id).toBe(t2);
      expect(groups[0].reason).toBe("same URI");
    });

    it("detects duplicates by same ISRC", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Test");
      const t1 = insertTrack(db, { title: "Song", artist: "Art", isrc: "USRC17607839" });
      const t2 = insertTrack(db, { title: "Song Remaster", artist: "Art", isrc: "USRC17607839" });
      svc.setPlaylistTracks(pl.id, [t1, t2]);

      const groups = svc.findDuplicates(pl.id);
      expect(groups).toHaveLength(1);
      expect(groups[0].reason).toBe("same ISRC");
    });

    it("detects duplicates by normalized title+artist", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Test");
      const t1 = insertTrack(db, { title: "My Song", artist: "The Artist" });
      const t2 = insertTrack(db, { title: "My Song", artist: "THE ARTIST" }); // case diff
      svc.setPlaylistTracks(pl.id, [t1, t2]);

      const groups = svc.findDuplicates(pl.id);
      expect(groups).toHaveLength(1);
      expect(groups[0].reason).toBe("same title + artist");
    });

    it("does not flag different tracks as duplicates", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Test");
      const t1 = insertTrack(db, { title: "Song A", artist: "Artist A" });
      const t2 = insertTrack(db, { title: "Song B", artist: "Artist B" });
      const t3 = insertTrack(db, { title: "Song C", artist: "Artist C" });
      svc.setPlaylistTracks(pl.id, [t1, t2, t3]);

      const groups = svc.findDuplicates(pl.id);
      expect(groups).toHaveLength(0);
    });

    it("groups multiple duplicates of the same track", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Test");
      const t1 = insertTrack(db, { title: "Song", artist: "Art", spotifyUri: "spotify:track:x" });
      const t2 = insertTrack(db, { title: "Song", artist: "Art", spotifyUri: "spotify:track:x" });
      const t3 = insertTrack(db, { title: "Song", artist: "Art", spotifyUri: "spotify:track:x" });
      svc.setPlaylistTracks(pl.id, [t1, t2, t3]);

      const groups = svc.findDuplicates(pl.id);
      expect(groups).toHaveLength(1);
      expect(groups[0].duplicates).toHaveLength(2);
    });

    it("returns empty for empty playlist", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Empty");
      const groups = svc.findDuplicates(pl.id);
      expect(groups).toHaveLength(0);
    });
  });

  describe("removeDuplicates", () => {
    it("removes duplicates and keeps first occurrence", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Test");
      const t1 = insertTrack(db, { title: "Song", artist: "Art", spotifyUri: "spotify:track:abc" });
      const t2 = insertTrack(db, { title: "Other", artist: "Other" });
      const t3 = insertTrack(db, { title: "Song Copy", artist: "Art Copy", spotifyUri: "spotify:track:abc" });
      svc.setPlaylistTracks(pl.id, [t1, t2, t3]);

      const result = svc.removeDuplicates(pl.id);

      expect(result.removed).toBe(1);
      const tracks = svc.getPlaylistTracks(pl.id);
      expect(tracks).toHaveLength(2);
      expect(tracks[0].id).toBe(t1);
      expect(tracks[1].id).toBe(t2);
    });

    it("dry-run does not modify playlist", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Test");
      const t1 = insertTrack(db, { title: "Song", artist: "Art", spotifyUri: "spotify:track:abc" });
      const t2 = insertTrack(db, { title: "Song Copy", artist: "Art Copy", spotifyUri: "spotify:track:abc" });
      svc.setPlaylistTracks(pl.id, [t1, t2]);

      const result = svc.removeDuplicates(pl.id, { dryRun: true });

      expect(result.removed).toBe(1);
      // Playlist should still have both tracks
      const tracks = svc.getPlaylistTracks(pl.id);
      expect(tracks).toHaveLength(2);
    });

    it("returns zero removed when no duplicates", () => {
      const { db } = createTestDb();
      const svc = PlaylistService.fromDb(db as any);

      const pl = svc.createLocalPlaylist("Test");
      const t1 = insertTrack(db, { title: "Song A", artist: "Art A" });
      const t2 = insertTrack(db, { title: "Song B", artist: "Art B" });
      svc.setPlaylistTracks(pl.id, [t1, t2]);

      const result = svc.removeDuplicates(pl.id);
      expect(result.removed).toBe(0);
      expect(result.groups).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // linkToSpotify
  // -------------------------------------------------------------------------
  describe("linkToSpotify", () => {
    it("sets spotifyId and snapshotId on a local-only playlist", () => {
      const pl = svc.createLocalPlaylist("Local Mix");
      expect(pl.spotifyId).toBeNull();

      svc.linkToSpotify(pl.id, "sp-new", "snap-1");

      const updated = svc.getPlaylist(pl.id);
      expect(updated?.spotifyId).toBe("sp-new");
      expect(updated?.snapshotId).toBe("snap-1");
    });

    it("is now findable by the new spotifyId", () => {
      const pl = svc.createLocalPlaylist("Local Mix");
      svc.linkToSpotify(pl.id, "sp-findme");

      expect(svc.getPlaylist("sp-findme")?.id).toBe(pl.id);
    });
  });

  // -------------------------------------------------------------------------
  // attachSpotifyMatch
  // -------------------------------------------------------------------------
  describe("attachSpotifyMatch", () => {
    function makeSpotifyTrack(overrides: Partial<{ id: string; uri: string }> = {}) {
      return {
        id: overrides.id ?? "sp-track-1",
        title: "Some Track",
        artist: "Some Artist",
        artists: ["Some Artist"],
        album: "Some Album",
        durationMs: 200_000,
        uri: overrides.uri ?? "spotify:track:sp-track-1",
      };
    }

    it("updates the local track in place when no row already owns the spotifyId", () => {
      const pl = svc.createLocalPlaylist("Local Mix");
      const trackId = insertTrack(db, { title: "Some Track", artist: "Some Artist", spotifyUri: null });
      svc.setPlaylistTracks(pl.id, [trackId]);

      svc.attachSpotifyMatch(pl.id, trackId, 0, makeSpotifyTrack());

      const tracks = svc.getPlaylistTracks(pl.id);
      expect(tracks).toHaveLength(1);
      expect(tracks[0].id).toBe(trackId);
      expect(tracks[0].spotifyUri).toBe("spotify:track:sp-track-1");
    });

    it("repoints the junction to an existing row instead of violating the spotifyId unique constraint", () => {
      const pl = svc.createLocalPlaylist("Local Mix");
      const localTrackId = insertTrack(db, { title: "Some Track", artist: "Some Artist", spotifyUri: null });
      // A different track row already owns this spotify_id (e.g. synced from another playlist)
      const canonicalTrackId = insertTrack(db, {
        title: "Some Track",
        artist: "Some Artist",
        spotifyId: "sp-track-1",
        spotifyUri: "spotify:track:sp-track-1",
      });
      svc.setPlaylistTracks(pl.id, [localTrackId]);

      svc.attachSpotifyMatch(pl.id, localTrackId, 0, makeSpotifyTrack());

      const tracks = svc.getPlaylistTracks(pl.id);
      expect(tracks).toHaveLength(1);
      expect(tracks[0].id).toBe(canonicalTrackId);
    });
  });

  describe("recordSyncResult (bg69)", () => {
    it("sets lastSyncError and lastSyncErrorAt on failure", () => {
      const pl = svc.createLocalPlaylist("Test");

      svc.recordSyncResult(pl.id, "Spotify API returned 429");

      const updated = svc.getPlaylist(pl.id);
      expect(updated?.lastSyncError).toBe("Spotify API returned 429");
      expect(updated?.lastSyncErrorAt).toBeGreaterThan(0);
    });

    it("clears lastSyncError and lastSyncErrorAt on success", () => {
      const pl = svc.createLocalPlaylist("Test");
      svc.recordSyncResult(pl.id, "some earlier failure");

      svc.recordSyncResult(pl.id, null);

      const updated = svc.getPlaylist(pl.id);
      expect(updated?.lastSyncError).toBeNull();
      expect(updated?.lastSyncErrorAt).toBeNull();
    });
  });
});
