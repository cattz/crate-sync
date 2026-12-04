import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";

import * as schema from "../../db/schema.js";

// POST /api/playlists/:id/lexicon against a real PlaylistService on an
// in-memory DB and a fake Lexicon HTTP API (bg93). The data-loss case:
// several Lexicon playlists share the Spotify playlist's name, and the old
// first-match-by-name lookup replaced the tracks of whichever came first.

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

let testDb: ReturnType<typeof drizzle<typeof schema>>;
let sqlite: InstanceType<typeof Database>;

vi.mock("../../db/client.js", () => ({ getDb: () => testDb }));
vi.mock("../../utils/retry.js", () => ({ withRetry: <T>(fn: () => Promise<T>) => fn() }));
vi.mock("../../config.js", () => ({
  loadConfig: () => ({ lexicon: { url: "http://lexicon.test", downloadRoot: "/tmp" } }),
}));

const { playlistRoutes } = await import("../routes/playlists.js");

function app() {
  const a = new Hono();
  a.route("/api/playlists", playlistRoutes);
  return a;
}

// ---- fake Lexicon -----------------------------------------------------------

interface FakePlaylist { id: number; name: string; type: string; parentId: number; trackIds: number[] }
let lex: { playlists: FakePlaylist[]; trackIds: number[]; nextId: number; writes: string[] };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function buildTree(parentId: number): unknown[] {
  return lex.playlists
    .filter((p) => p.parentId === parentId)
    .map((p) => ({ ...p, trackIds: undefined, playlists: buildTree(p.id) }));
}

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const path = url.pathname.replace(/^\/v1/, "");

  if (path === "/tracks") {
    const offset = Number(url.searchParams.get("offset") ?? 0);
    return json({ data: { tracks: offset ? [] : lex.trackIds.map((id) => ({ id, title: `t${id}`, artist: "a" })) } });
  }
  if (path === "/playlists" && method === "GET") {
    return json({ data: { playlists: [{ id: 1, name: "ROOT", type: "1", parentId: null, playlists: buildTree(1) }] } });
  }
  if (path === "/playlist" && method === "GET") {
    const p = lex.playlists.find((x) => x.id === Number(url.searchParams.get("id")));
    return p ? json({ data: { playlist: p } }) : json({ message: "PlaylistNotExist", errorCode: 101 }, 400);
  }
  if (path === "/playlist" && method === "POST") {
    const p = { id: lex.nextId++, name: body.name, type: "2", parentId: 1, trackIds: [] };
    lex.playlists.push(p);
    lex.writes.push(`create ${p.id}`);
    return json({ data: { playlist: p } });
  }
  if (path === "/playlist" && method === "PATCH") {
    const p = lex.playlists.find((x) => x.id === body.id)!;
    p.parentId = body.parentId;
    lex.writes.push(`move ${p.id}`);
    return json({ data: { playlist: p } });
  }
  if (path === "/playlist-tracks") {
    const p = lex.playlists.find((x) => x.id === body.id)!;
    lex.writes.push(`${method} tracks ${p.id}`);
    if (method === "DELETE") p.trackIds = p.trackIds.filter((t) => !body.trackIds.includes(t));
    else p.trackIds.push(...body.trackIds);
    return json({ data: {} });
  }
  throw new Error(`unexpected ${method} ${path}`);
}

// ---- fixtures ---------------------------------------------------------------

/** A crate-sync playlist whose tracks are confirmed-matched to Lexicon tracks 11, 12. */
function seedPlaylist(name: string, lexiconPlaylistId: string | null = null): string {
  const id = crypto.randomUUID();
  const now = Date.now();
  testDb.insert(schema.playlists).values({ id, name, spotifyId: `sp-${id}`, lexiconPlaylistId, createdAt: now, updatedAt: now }).run();
  [11, 12].forEach((lexTrack, i) => {
    const trackId = crypto.randomUUID();
    testDb.insert(schema.tracks)
      .values({ id: trackId, spotifyId: `sp-${trackId}`, title: `T${i}`, artist: "A", durationMs: 200_000, createdAt: now, updatedAt: now })
      .run();
    testDb.insert(schema.playlistTracks).values({ playlistId: id, trackId, position: i }).run();
    testDb.insert(schema.matches)
      .values({
        id: crypto.randomUUID(), sourceType: "spotify", sourceId: trackId, targetType: "lexicon",
        targetId: String(lexTrack), score: 1, confidence: "high", method: "isrc", status: "confirmed",
        createdAt: now, updatedAt: now,
      })
      .run();
  });
  return id;
}

async function push(playlistId: string) {
  const res = await app().request(`/api/playlists/${playlistId}/lexicon`, { method: "POST" });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

const storedLink = (id: string) =>
  testDb.select().from(schema.playlists).where(eq(schema.playlists.id, id)).get()?.lexiconPlaylistId;

beforeEach(() => {
  sqlite = new Database(":memory:");
  testDb = drizzle(sqlite, { schema });
  migrate(testDb, { migrationsFolder });
  lex = {
    trackIds: [11, 12, 99],
    nextId: 500,
    writes: [],
    playlists: [
      { id: 30, name: "Spotify", type: "1", parentId: 1, trackIds: [] },
      { id: 207, name: "Electronica", type: "2", parentId: 1, trackIds: [99] }, // hand-built set
      { id: 135, name: "Electronica", type: "2", parentId: 1, trackIds: [99] }, // hand-built set
      { id: 92, name: "Electronica", type: "3", parentId: 1, trackIds: [] }, // smartlist
      { id: 72, name: "DJP/25/Genre/SL/Indie", type: "2", parentId: 1, trackIds: [99] },
    ],
  };
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});

afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
});

describe("POST /api/playlists/:id/lexicon", () => {
  it("refuses an ambiguous name with 409 and touches no Lexicon playlist", async () => {
    const id = seedPlaylist("Electronica");
    const { status, json: body } = await push(id);

    expect(status).toBe(409);
    expect(body.candidates.map((c: { id: string }) => c.id).sort()).toEqual(["135", "207"]);
    expect(lex.writes).toEqual([]);
    expect(lex.playlists.find((p) => p.id === 207)!.trackIds).toEqual([99]);
    expect(lex.playlists.find((p) => p.id === 135)!.trackIds).toEqual([99]);
    expect(storedLink(id)).toBeNull();
  });

  it("pushes into the explicitly linked playlist even though the name is ambiguous", async () => {
    const id = seedPlaylist("Electronica", "135");
    const { status, json: body } = await push(id);

    expect(status).toBe(200);
    expect(body.linkedBy).toBe("stored");
    expect(lex.playlists.find((p) => p.id === 135)!.trackIds).toEqual([11, 12]);
    expect(lex.playlists.find((p) => p.id === 207)!.trackIds).toEqual([99]);
  });

  it("links by unique name, stores the id, then follows it after a Lexicon rename", async () => {
    const id = seedPlaylist("DJP/25/Genre/SL/Indie");
    const first = await push(id);
    expect(first.json.linkedBy).toBe("name");
    expect(storedLink(id)).toBe("72");

    lex.playlists.find((p) => p.id === 72)!.name = "Indie SL (renamed in Lexicon)";
    const second = await push(id);
    expect(second.json.linkedBy).toBe("stored");
    expect(second.json.lexiconPlaylistId).toBe("72");
    expect(lex.writes.some((w) => w.startsWith("create"))).toBe(false);
    expect(lex.playlists.find((p) => p.id === 72)!.trackIds).toEqual([11, 12]);
  });

  it("creates a missing playlist inside the Spotify folder and stores its id", async () => {
    const id = seedPlaylist("Brand new");
    const { status, json: body } = await push(id);

    expect(status).toBe(200);
    expect(body.linkedBy).toBe("created");
    const created = lex.playlists.find((p) => p.name === "Brand new")!;
    expect(created.parentId).toBe(30);
    expect(created.trackIds).toEqual([11, 12]);
    expect(storedLink(id)).toBe(String(created.id));
  });

  it("re-links when the stored playlist was deleted in Lexicon, with a warning", async () => {
    const id = seedPlaylist("DJP/25/Genre/SL/Indie", "4242");
    const { status, json: body } = await push(id);

    expect(status).toBe(200);
    expect(body.linkedBy).toBe("name");
    expect(body.warning).toMatch(/no longer exists; re-linked/);
    expect(storedLink(id)).toBe("72");
  });

  it("refuses when the name match is already linked to another playlist", async () => {
    seedPlaylist("Other name", "72");
    const id = seedPlaylist("DJP/25/Genre/SL/Indie");
    const { status } = await push(id);

    expect(status).toBe(409);
    expect(lex.writes).toEqual([]);
  });
});
