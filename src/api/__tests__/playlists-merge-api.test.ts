import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { Hono } from "hono";

import * as schema from "../../db/schema.js";

// POST /api/playlists/merge against a real PlaylistService on an in-memory DB.
// iis4: a "new" target used to be created before the merge, outside its
// transaction, so a failed merge left an empty playlist behind.

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

let testDb: ReturnType<typeof drizzle<typeof schema>>;
let sqlite: InstanceType<typeof Database>;

vi.mock("../../db/client.js", () => ({
  getDb: () => testDb,
}));

const { playlistRoutes } = await import("../routes/playlists.js");

function app() {
  const a = new Hono();
  a.route("/api/playlists", playlistRoutes);
  return a;
}

function seedPlaylist(name: string, trackCount: number): string {
  const id = crypto.randomUUID();
  const now = Date.now();
  testDb.insert(schema.playlists).values({ id, name, spotifyId: `sp-${id}`, createdAt: now, updatedAt: now }).run();
  for (let i = 0; i < trackCount; i++) {
    const trackId = crypto.randomUUID();
    testDb.insert(schema.tracks)
      .values({ id: trackId, spotifyId: `sp-${trackId}`, title: `${name} ${i}`, artist: "A", durationMs: 200_000, createdAt: now, updatedAt: now })
      .run();
    testDb.insert(schema.playlistTracks).values({ playlistId: id, trackId, position: i }).run();
    testDb.insert(schema.downloads)
      .values({ id: crypto.randomUUID(), trackId, playlistId: id, status: "done", origin: "not_found", createdAt: now })
      .run();
  }
  return id;
}

async function merge(body: Record<string, unknown>) {
  const res = await app().request("/api/playlists/merge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const playlistNames = () => testDb.select().from(schema.playlists).all().map((p) => p.name).sort();

beforeEach(() => {
  sqlite = new Database(":memory:");
  testDb = drizzle(sqlite, { schema });
  migrate(testDb, { migrationsFolder });
});

afterEach(() => {
  sqlite.close();
});

describe("POST /api/playlists/merge", () => {
  it("merges into a new playlist and deletes sources that have downloads", async () => {
    const a = seedPlaylist("A", 2);
    const b = seedPlaylist("B", 3);

    const { status, json } = await merge({ targetId: "new", targetName: "A+B", sourceIds: [a, b], deleteSources: true });

    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, added: 5, duplicates: 0, sourcesDeleted: 2 });
    expect(playlistNames()).toEqual(["A+B"]);
    const targetId = json.targetId as string;
    expect(testDb.select().from(schema.playlistTracks).all().every((pt) => pt.playlistId === targetId)).toBe(true);
    // Done downloads keep their history, detached from the deleted sources
    expect(testDb.select().from(schema.downloads).all().map((d) => d.playlistId)).toEqual(Array(5).fill(null));
  });

  it("leaves no new playlist behind when the merge fails", async () => {
    const a = seedPlaylist("A", 2);
    sqlite.exec(
      "CREATE TRIGGER fail_pl_delete BEFORE DELETE ON playlists BEGIN SELECT RAISE(ABORT, 'forced failure'); END;",
    );

    const { status, json } = await merge({ targetId: "new", targetName: "Orphan?", sourceIds: [a], deleteSources: true });

    expect(status).toBe(400);
    expect(json.error).toMatch(/forced failure/);
    expect(playlistNames()).toEqual(["A"]);
  });

  it("still refuses to merge a playlist into itself", async () => {
    const a = seedPlaylist("A", 1);

    const { status } = await merge({ targetId: a, sourceIds: [a] });

    expect(status).toBe(400);
  });
});
