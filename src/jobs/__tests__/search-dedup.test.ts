import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";
import { findReusableDownloadRow } from "../handlers/search.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

let db: ReturnType<typeof drizzle<typeof schema>>;
let sqlite: InstanceType<typeof Database>;

function seedTrack() {
  const id = crypto.randomUUID();
  const now = Date.now();
  db.insert(schema.tracks)
    .values({
      id,
      spotifyId: `sp-${id.slice(0, 8)}`,
      title: "Track",
      artist: "Artist",
      durationMs: 200_000,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

function seedPlaylist() {
  const id = crypto.randomUUID();
  const now = Date.now();
  db.insert(schema.playlists)
    .values({ id, spotifyId: `sp-pl-${id.slice(0, 8)}`, name: "PL", createdAt: now, updatedAt: now })
    .run();
  return id;
}

function seedDownload(
  trackId: string,
  playlistId: string | null,
  status: schema.Download["status"],
  createdAt: number,
) {
  const id = crypto.randomUUID();
  db.insert(schema.downloads)
    .values({ id, trackId, playlistId, status, origin: "not_found", createdAt })
    .run();
  return id;
}

describe("findReusableDownloadRow (bg67)", () => {
  beforeEach(() => {
    sqlite = new Database(":memory:");
    sqlite.pragma("journal_mode = WAL");
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder });
  });

  afterEach(() => {
    sqlite.close();
  });

  it("converges rows with no playlist too (eq with NULL never matched)", () => {
    const trackId = seedTrack();
    const now = Date.now();
    seedDownload(trackId, null, "failed", now - 2000);
    seedDownload(trackId, null, "wishlisted", now - 1000);
    const newest = seedDownload(trackId, null, "wishlisted", now);
    const other = seedDownload(trackId, seedPlaylist(), "wishlisted", now);

    const result = findReusableDownloadRow(db, trackId, null);

    expect(result?.id).toBe(newest);
    const left = db.select().from(schema.downloads).all().map((r) => r.id).sort();
    expect(left).toEqual([newest, other].sort());
  });

  it("returns undefined when there is no existing row", () => {
    const trackId = seedTrack();
    const playlistId = seedPlaylist();

    const result = findReusableDownloadRow(db, trackId, playlistId);
    expect(result).toBeUndefined();
  });

  it("returns the single existing non-done row", () => {
    const trackId = seedTrack();
    const playlistId = seedPlaylist();
    const rowId = seedDownload(trackId, playlistId, "wishlisted", Date.now());

    const result = findReusableDownloadRow(db, trackId, playlistId);
    expect(result?.id).toBe(rowId);
  });

  it("ignores a done row — a genuinely completed download is never reused", () => {
    const trackId = seedTrack();
    const playlistId = seedPlaylist();
    seedDownload(trackId, playlistId, "done", Date.now());

    const result = findReusableDownloadRow(db, trackId, playlistId);
    expect(result).toBeUndefined();
  });

  it("converges duplicates: keeps the newest non-done row and deletes the rest", () => {
    const trackId = seedTrack();
    const playlistId = seedPlaylist();
    const now = Date.now();
    // Reproduces the bg67 report: a stuck downloading row alongside a
    // separate wishlisted row for the same track+playlist.
    seedDownload(trackId, playlistId, "downloading", now - 10_000);
    const newest = seedDownload(trackId, playlistId, "wishlisted", now);

    const result = findReusableDownloadRow(db, trackId, playlistId);
    expect(result?.id).toBe(newest);

    const remaining = db
      .select()
      .from(schema.downloads)
      .where(eq(schema.downloads.trackId, trackId))
      .all();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(newest);
  });

  it("scopes to the given playlist — does not touch or return rows for a different playlist", () => {
    const trackId = seedTrack();
    const playlistA = seedPlaylist();
    const playlistB = seedPlaylist();
    const rowA = seedDownload(trackId, playlistA, "wishlisted", Date.now());
    const rowB = seedDownload(trackId, playlistB, "wishlisted", Date.now());

    const result = findReusableDownloadRow(db, trackId, playlistA);
    expect(result?.id).toBe(rowA);

    const stillThere = db.select().from(schema.downloads).where(eq(schema.downloads.id, rowB)).get();
    expect(stillThere).toBeDefined();
  });

  describe("includeDone (bg75)", () => {
    it("still ignores done rows by default (unchanged behavior for addToWishlist)", () => {
      const trackId = seedTrack();
      const playlistId = seedPlaylist();
      seedDownload(trackId, playlistId, "done", Date.now());

      const result = findReusableDownloadRow(db, trackId, playlistId);
      expect(result).toBeUndefined();
    });

    it("returns a done row when includeDone is set", () => {
      const trackId = seedTrack();
      const playlistId = seedPlaylist();
      const rowId = seedDownload(trackId, playlistId, "done", Date.now());

      const result = findReusableDownloadRow(db, trackId, playlistId, { includeDone: true });
      expect(result?.id).toBe(rowId);
    });

    it("converges repeated done rows for the same pair, reproducing the bg75 report", () => {
      const trackId = seedTrack();
      const playlistId = seedPlaylist();
      const now = Date.now();
      // Same track re-searched and re-placed many times (Lexicon match
      // never resolves to confirmed) — each run used to insert a fresh
      // done row instead of reusing one.
      seedDownload(trackId, playlistId, "done", now - 30_000);
      seedDownload(trackId, playlistId, "done", now - 20_000);
      seedDownload(trackId, playlistId, "done", now - 10_000);
      const newest = seedDownload(trackId, playlistId, "done", now);

      const result = findReusableDownloadRow(db, trackId, playlistId, { includeDone: true });
      expect(result?.id).toBe(newest);

      const remaining = db
        .select()
        .from(schema.downloads)
        .where(eq(schema.downloads.trackId, trackId))
        .all();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].id).toBe(newest);
    });

    it("prefers a done row over an older non-done row when includeDone is set", () => {
      const trackId = seedTrack();
      const playlistId = seedPlaylist();
      const now = Date.now();
      seedDownload(trackId, playlistId, "wishlisted", now - 10_000);
      const doneRow = seedDownload(trackId, playlistId, "done", now);

      const result = findReusableDownloadRow(db, trackId, playlistId, { includeDone: true });
      expect(result?.id).toBe(doneRow);

      // Converges to a single row regardless of status mix
      const remaining = db.select().from(schema.downloads).where(eq(schema.downloads.trackId, trackId)).all();
      expect(remaining).toHaveLength(1);
    });
  });
});
