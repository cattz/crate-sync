/**
 * crate-sync writes no tags in Lexicon (feuz): tags there are made by hand.
 *
 * Uses the real LexiconService against a fake Lexicon HTTP API, so any write
 * is caught whichever method it goes through.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "../../db/schema.js";
import {
  DrizzlePlaylistRepository,
  DrizzleTrackRepository,
  DrizzlePlaylistTrackRepository,
  DrizzleMatchRepository,
  DrizzleDownloadRepository,
} from "../../db/repositories/index.js";
import type { Config } from "../../config.js";
import { LexiconService } from "../lexicon-service.js";
import { SyncPipeline } from "../sync-pipeline.js";

// tagCategory: a config.json from before feuz may still carry it
const CONFIG = {
  lexicon: { url: "http://localhost:48624", downloadRoot: "/tmp/test-dl", tagCategory: { name: "Spotify Playlists", color: "#1DB954" } },
  matching: { autoAcceptThreshold: 0.9, reviewThreshold: 0.7 },
} as unknown as Config;

type LexTrack = { id: number; title: string; artist: string; duration: number; location: string; tags: number[] };

function fakeLexicon(tracks: LexTrack[]) {
  const writes: string[] = [];
  const tags = [
    { id: 23, categoryId: 1, label: "Indie" },
    { id: 78, categoryId: 2, label: "MT" },
    { id: 117, categoryId: 3, label: "Quinto" },
  ];
  const fetchFn = vi.fn(async (url: string, opts: RequestInit = {}) => {
    const method = opts.method ?? "GET";
    const body = opts.body ? JSON.parse(String(opts.body)) : {};
    const path = new URL(String(url)).pathname;
    let json: unknown = {};
    if (method !== "GET") {
      writes.push(`${method} ${path}`);
      if (path.endsWith("/track") && body.edits?.tags) {
        tracks.find((t) => t.id === body.id)!.tags = body.edits.tags;
      } else {
        json = { id: 900 + writes.length, ...body };
      }
    } else if (path.endsWith("/tags")) {
      json = { data: { categories: [{ id: 3, label: "Spotify Playlists" }], tags } };
    } else if (path.endsWith("/track")) {
      const id = Number(new URL(String(url)).searchParams.get("id"));
      json = { data: { track: tracks.find((t) => t.id === id) } };
    } else if (path.endsWith("/tracks")) {
      json = { data: { tracks, total: tracks.length } };
    }
    return {
      ok: true, status: 200, statusText: "OK", headers: new Headers(),
      json: async () => json, text: async () => JSON.stringify(json),
    } as unknown as Response;
  });
  return { fetchFn, writes };
}

describe("matching leaves Lexicon tags untouched (feuz)", () => {
  let sqlite: InstanceType<typeof Database>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let pipeline: SyncPipeline;
  let tracks: LexTrack[];
  let writes: string[];

  beforeEach(() => {
    sqlite = new Database(":memory:");
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "src/db/migrations" });

    tracks = [
      { id: 1, title: "Blue Monday", artist: "New Order", duration: 230, location: "/m/a/blue-monday.flac", tags: [23, 78, 117] },
      // Same file name in another format: the old code tagged these too
      { id: 2, title: "Other", artist: "Someone", duration: 100, location: "/m/b/blue-monday.mp3", tags: [23] },
      { id: 3, title: "Untagged", artist: "Nobody", duration: 180, location: "/m/c/untagged.flac", tags: [] },
    ];
    const lex = fakeLexicon(tracks);
    writes = lex.writes;
    vi.stubGlobal("fetch", lex.fetchFn);

    pipeline = new SyncPipeline(CONFIG, {
      playlists: new DrizzlePlaylistRepository(db),
      tracks: new DrizzleTrackRepository(db),
      playlistTracks: new DrizzlePlaylistTrackRepository(db),
      matches: new DrizzleMatchRepository(db),
      downloads: new DrizzleDownloadRepository(db),
      lexiconService: new LexiconService(CONFIG.lexicon),
    });

    // An archived list with crate-sync-side labels
    db.insert(schema.playlists)
      .values({ id: "pl", name: "DJP/Archive/25/Indie/DF", tags: JSON.stringify(["Deep House"]) })
      .run();
    db.insert(schema.tracks)
      .values({ id: "t1", title: "Blue Monday", artist: "New Order", durationMs: 230_000 })
      .run();
    db.insert(schema.playlistTracks).values({ id: "pt1", playlistId: "pl", trackId: "t1", position: 0 }).run();
  });

  afterEach(() => {
    sqlite.close();
    vi.unstubAllGlobals();
  });

  function expectUntouched() {
    expect(writes).toEqual([]);
    expect(tracks.map((t) => t.tags)).toEqual([[23, 78, 117], [23], []]);
  }

  it("matching a playlist, first time and again with a stored match", async () => {
    const first = await pipeline.matchPlaylist("pl");
    expect(first.confirmed.map((m) => m.lexiconTrackId)).toEqual(["1"]);
    const again = await pipeline.matchPlaylist("pl");
    expect(again.confirmed).toHaveLength(1);
    expectUntouched();
  });

  it("matching one track, first time and again with a stored match", async () => {
    expect((await pipeline.matchTrack("t1")).status).toBe("confirmed");
    expect((await pipeline.matchTrack("t1")).status).toBe("confirmed");
    expectUntouched();
  });

  it("a dry run", async () => {
    expect((await pipeline.dryRun("pl")).confirmed).toHaveLength(1);
    expectUntouched();
  });

  it("keeps the playlist's own labels in crate-sync", async () => {
    await pipeline.matchPlaylist("pl");
    expect(db.select().from(schema.playlists).get()!.tags).toBe('["Deep House"]');
  });
});
