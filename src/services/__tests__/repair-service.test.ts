import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "../../db/schema.js";
import { PlaylistService } from "../playlist-service.js";
import { createRepairedPlaylist, planRepair, replaceWithRepaired } from "../repair-service.js";
import { fileRepairCache, memoryRepairCache } from "../repair-cache.js";
import type { SpotifyTrack } from "../../types/spotify.js";

const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");

let sqlite: InstanceType<typeof Database>;
let db: ReturnType<typeof drizzle<typeof schema>>;
let svc: PlaylistService;

const sp = (artist: string, title: string, seconds = 200): SpotifyTrack => ({
  id: `id-${title}`, uri: `spotify:track:${title}`, artist, artists: [artist], title, album: "", durationMs: seconds * 1000,
});

function mockSpotify(catalog: SpotifyTrack[] = []) {
  const calls: string[] = [];
  const log = <T>(name: string, value: T) => vi.fn(async (..._args: unknown[]) => { calls.push(name); return value; });
  return {
    calls,
    searchTracks: vi.fn(async (q: string) => catalog.filter((t) => q.includes(t.title))),
    createPlaylist: log("create", { id: "sp-repaired" }),
    addTracksToPlaylist: log("add", undefined),
    getPlaylistDetails: log("details", { name: "Mix-repaired", description: "" }),
    getPlaylistTracks: log("tracks", [sp("A", "One")] as SpotifyTrack[]),
    renamePlaylist: log("rename", undefined),
    deletePlaylist: log("delete", undefined),
  };
}
// The mock covers exactly the client methods repair uses
const as = (m: ReturnType<typeof mockSpotify>) => m as never;

function seed(tracks: Array<{ title: string; artist?: string; local?: boolean; seconds?: number }>) {
  db.insert(schema.playlists).values({ id: "p1", name: "Mix", spotifyId: "sp-orig", isOwned: 1 }).run();
  tracks.forEach((t, i) => {
    const local = t.local ?? true;
    db.insert(schema.tracks).values({
      id: `t${i}`, spotifyId: `s${i}`, title: t.title, artist: t.artist ?? "A", durationMs: (t.seconds ?? 200) * 1000,
      isLocal: local ? 1 : 0, spotifyUri: local ? `spotify:local:A::${t.title}:200` : `spotify:track:real${i}`,
    }).run();
    db.insert(schema.playlistTracks).values({ playlistId: "p1", trackId: `t${i}`, position: i }).run();
  });
}

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });
  svc = PlaylistService.fromDb(db as never);
});
afterEach(() => sqlite.close());

describe("planRepair", () => {
  it("sorts tracks into found, to check, not found and kept, and writes nothing", async () => {
    seed([{ title: "One" }, { title: "Kept", local: false }, { title: "Two", seconds: 100 }, { title: "Gone" }]);
    const spotify = mockSpotify([sp("A", "One"), sp("A", "Two")]);
    const plan = await planRepair("p1", svc, as(spotify), memoryRepairCache());

    expect(plan.replaced.map((r) => r.original.id)).toEqual(["t0"]);
    expect(plan.review.map((r) => [r.original.id, r.durationDiff])).toEqual([["t2", 100]]);
    expect(plan.notFound.map((t) => t.id)).toEqual(["t3"]);
    expect(plan).toMatchObject({ kept: 1, total: 4, failed: [] });
    expect(plan.entries).toEqual([
      { uri: "spotify:track:One" }, { uri: "spotify:track:real1" }, { uri: "spotify:track:Two", reviewId: "t2" },
    ]);
    expect(spotify.calls).toEqual([]);
  });

  it("goes on after a failed search and retries it on the next run", async () => {
    seed([{ title: "One" }, { title: "Two" }]);
    const spotify = mockSpotify([sp("A", "One"), sp("A", "Two")]);
    spotify.searchTracks.mockRejectedValueOnce(new Error("boom"));
    const cache = memoryRepairCache();

    const first = await planRepair("p1", svc, as(spotify), cache);
    expect(first.failed).toMatchObject([{ id: "t0", error: "boom" }]);
    expect(first.replaced).toHaveLength(1);

    const second = await planRepair("p1", svc, as(spotify), cache);
    expect(second.replaced).toHaveLength(2);
    expect(spotify.searchTracks).toHaveBeenCalledTimes(3); // "Two" came from the cache
  });

  it("handles an empty playlist", async () => {
    seed([]);
    const plan = await planRepair("p1", svc, as(mockSpotify()), memoryRepairCache());
    expect(plan).toMatchObject({ total: 0, entries: [] });
  });
});

describe("createRepairedPlaylist", () => {
  const plan = (s: ReturnType<typeof mockSpotify>) => planRepair("p1", svc, as(s), memoryRepairCache());

  it("adds doubtful tracks only when accepted, and never touches the original", async () => {
    seed([{ title: "One" }, { title: "Two", seconds: 100 }]);
    const spotify = mockSpotify([sp("A", "One"), sp("A", "Two")]);
    const p = await plan(spotify);

    expect(await createRepairedPlaylist(p, svc, as(spotify))).toMatchObject({ added: 1, missing: 1, name: "Mix-repaired" });
    expect(spotify.addTracksToPlaylist).toHaveBeenLastCalledWith("sp-repaired", ["spotify:track:One"]);
    expect(await createRepairedPlaylist(p, svc, as(spotify), ["t1"])).toMatchObject({ added: 2, missing: 0 });
    expect(spotify.calls).toEqual(["create", "add", "create", "add"]);
    expect(svc.getPlaylist("p1")?.spotifyId).toBe("sp-orig");
  });

  it("creates nothing when no track was found or a search failed", async () => {
    seed([{ title: "Gone" }]);
    const spotify = mockSpotify();
    await expect(createRepairedPlaylist(await plan(spotify), svc, as(spotify))).rejects.toThrow("Nothing to add");
    spotify.searchTracks.mockRejectedValueOnce(new Error("boom"));
    await expect(createRepairedPlaylist(await plan(spotify), svc, as(spotify))).rejects.toThrow("searches failed");
    expect(spotify.calls).toEqual([]);
  });
});

describe("replaceWithRepaired", () => {
  const replace = (s: ReturnType<typeof mockSpotify>, id = "sp-repaired") => replaceWithRepaired("p1", id, svc, as(s));

  it("deletes the original last", async () => {
    seed([{ title: "One" }]);
    const spotify = mockSpotify();
    await replace(spotify);
    expect(spotify.calls).toEqual(["details", "tracks", "rename", "delete"]);
    expect(spotify.deletePlaylist).toHaveBeenCalledWith("sp-orig");
    expect(svc.getPlaylist("p1")?.spotifyId).toBe("sp-repaired");
    expect(svc.getPlaylistTracks("p1").map((t) => t.spotifyUri)).toEqual(["spotify:track:One"]);
  });

  it("works when a sync already imported the repaired playlist", async () => {
    seed([{ title: "One" }]);
    db.insert(schema.playlists).values({ id: "p2", name: "Mix-repaired", spotifyId: "sp-repaired" }).run();
    await replace(mockSpotify());
    expect(svc.getPlaylists().map((p) => [p.id, p.spotifyId])).toEqual([["p1", "sp-repaired"]]);
  });

  it.each([
    ["the repaired playlist is empty", (s: ReturnType<typeof mockSpotify>) => s.getPlaylistTracks.mockResolvedValue([]), "sp-repaired"],
    ["the id is some other playlist", (s: ReturnType<typeof mockSpotify>) => s.getPlaylistDetails.mockResolvedValue({ name: "Other", description: "" }), "sp-repaired"],
    ["the id is the original", () => {}, "sp-orig"],
    ["the rename fails", (s: ReturnType<typeof mockSpotify>) => s.renamePlaylist.mockRejectedValue(new Error("x")), "sp-repaired"],
    ["reading the repaired playlist fails", (s: ReturnType<typeof mockSpotify>) => s.getPlaylistTracks.mockRejectedValue(new Error("x")), "sp-repaired"],
  ])("deletes nothing when %s", async (_name, breakIt, id) => {
    seed([{ title: "One" }]);
    const spotify = mockSpotify();
    breakIt(spotify);
    await expect(replace(spotify, id)).rejects.toThrow();
    expect(spotify.deletePlaylist).not.toHaveBeenCalled();
    expect(svc.getPlaylist("p1")?.spotifyId).toBe("sp-orig");
    expect(svc.getPlaylistTracks("p1")).toHaveLength(1);
  });
});

describe("fileRepairCache", () => {
  it("survives a restart, merges with other writers and tolerates a broken file", () => {
    const dir = mkdtempSync(join(tmpdir(), "repair-cache-"));
    try {
      const path = join(dir, "sub", "c.json");
      const [a, b] = [fileRepairCache(path), fileRepairCache(path)];
      a.set("one", [sp("A", "One")]);
      a.save();
      b.set("none", []);
      b.save();
      expect(fileRepairCache(path).get("one")?.[0].title).toBe("One");
      expect(fileRepairCache(path).get("none")).toEqual([]);
      writeFileSync(path, "{");
      expect(fileRepairCache(path).get("one")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
