import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import * as schema from "../../db/schema.js";

const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
let testDb: ReturnType<typeof drizzle<typeof schema>>;
let sqlite: InstanceType<typeof Database>;

const spotify = vi.hoisted(() => ({
  isAuthenticated: vi.fn(async () => true),
  searchTracks: vi.fn(),
  createPlaylist: vi.fn(async () => ({ id: "sp-new" })),
  addTracksToPlaylist: vi.fn(),
  getPlaylistDetails: vi.fn(async () => ({ name: "Mix-repaired", description: "" })),
  getPlaylistTracks: vi.fn(),
  renamePlaylist: vi.fn(),
  deletePlaylist: vi.fn(),
}));
vi.mock("../../db/client.js", () => ({ getDb: () => testDb }));
vi.mock("../../services/spotify-service.js", () => ({ SpotifyService: vi.fn(function () { return spotify; }) }));
vi.mock("../../services/repair-cache.js", async (orig) => {
  const mod = await orig<typeof import("../../services/repair-cache.js")>();
  return { ...mod, fileRepairCache: mod.memoryRepairCache };
});

const { playlistRoutes } = await import("../routes/playlists.js");

async function post(path: string, body?: unknown) {
  const app = new Hono().route("/api/playlists", playlistRoutes);
  const res = await app.request(`/api/playlists/p1${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const one = { id: "one", uri: "spotify:track:one", title: "One", artist: "A", artists: ["A"], album: "", durationMs: 200_000 };

beforeEach(() => {
  vi.clearAllMocks();
  spotify.searchTracks.mockResolvedValue([one]);
  spotify.getPlaylistTracks.mockResolvedValue([one]);
  sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  testDb = drizzle(sqlite, { schema });
  migrate(testDb, { migrationsFolder });
  testDb.insert(schema.playlists).values({ id: "p1", name: "Mix", spotifyId: "sp-orig" }).run();
  testDb.insert(schema.tracks).values({
    id: "t1", title: "One", artist: "A", durationMs: 200_000, isLocal: 1, spotifyUri: "spotify:local:A::One:200",
  }).run();
  testDb.insert(schema.playlistTracks).values({ playlistId: "p1", trackId: "t1", position: 0 }).run();
});
afterEach(() => sqlite.close());

describe("playlist repair API", () => {
  it("previews without writing to Spotify", async () => {
    const { status, json } = await post("/repair");
    expect(status).toBe(200);
    expect(json.replaced).toHaveLength(1);
    expect(spotify.createPlaylist).not.toHaveBeenCalled();
  });

  it("creates the repaired playlist and keeps the original", async () => {
    expect(await post("/repair/create", {})).toMatchObject({ status: 200, json: { spotifyId: "sp-new", added: 1 } });
    expect(spotify.deletePlaylist).not.toHaveBeenCalled();
  });

  it("refuses to replace the original unless the deletion is explicit", async () => {
    expect((await post("/repair/accept", { repairedSpotifyId: "sp-new" })).status).toBe(400);
    expect((await post("/repair/accept", { deleteOriginal: true })).status).toBe(400);
    expect(spotify.deletePlaylist).not.toHaveBeenCalled();

    expect((await post("/repair/accept", { repairedSpotifyId: "sp-new", deleteOriginal: true })).status).toBe(200);
    expect(spotify.deletePlaylist).toHaveBeenCalledWith("sp-orig");
  });
});
