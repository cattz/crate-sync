import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";

import * as schema from "../../db/schema.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

let testDb: ReturnType<typeof drizzle<typeof schema>>;
let sqlite: InstanceType<typeof Database>;
let root: string;

vi.mock("../../db/client.js", () => ({ getDb: () => testDb }));

vi.mock("../../config.js", () => ({
  loadConfig: () => ({
    spotify: { clientId: "", clientSecret: "", redirectUri: "" },
    lexicon: { url: "http://localhost:48624", downloadRoot: root },
    soulseek: { slskdUrl: "http://localhost:5030", slskdApiKey: "", searchDelayMs: 0, downloadDir: "/nonexistent" },
    matching: { autoAcceptThreshold: 0.9, reviewThreshold: 0.7 },
    download: { formats: ["flac"], minBitrate: 320, concurrency: 2 },
    jobRunner: { pollIntervalMs: 1000 },
  }),
  saveConfig: vi.fn(),
}));

const mockGetTracks = vi.fn();
vi.mock("../../services/lexicon-service.js", () => ({
  LexiconService: vi.fn().mockImplementation(function () {
    return { getTracks: mockGetTracks };
  }),
}));

import { createApp } from "../server.js";

let app: ReturnType<typeof createApp>;

beforeEach(() => {
  sqlite = new Database(":memory:");
  testDb = drizzle(sqlite, { schema });
  migrate(testDb, { migrationsFolder });
  root = mkdtempSync(join(tmpdir(), "bg91-api-"));
  mockGetTracks.mockReset().mockResolvedValue([]);
  app = createApp();
});

afterEach(() => {
  sqlite.close();
  rmSync(root, { recursive: true, force: true });
});

/** A playlist with n done downloads whose files are gone (folder still there). */
function seedLost(name: string, n: number): string {
  mkdirSync(join(root, name));
  const pl = testDb.insert(schema.playlists).values({ name }).returning().get();
  for (let i = 0; i < n; i++) {
    const t = testDb.insert(schema.tracks).values({ title: `T${i}`, artist: "A", durationMs: 1 }).returning().get();
    testDb
      .insert(schema.downloads)
      .values({ trackId: t.id, playlistId: pl.id, status: "done", filePath: join(root, name, `${i}.flac`) })
      .run();
  }
  return pl.id;
}

function countStatus(playlistId: string, status: string) {
  return testDb.select().from(schema.downloads).where(eq(schema.downloads.playlistId, playlistId)).all()
    .filter((d) => d.status === status).length;
}

const jobsOf = (type: string) => testDb.select().from(schema.jobs).all().filter((j) => j.type === type);

async function post(path: string, body?: unknown) {
  const res = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json() };
}

describe("GET /api/downloads/held", () => {
  it("is empty before any sweep", async () => {
    const res = await app.request("/api/downloads/held");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ checkedAt: null, held: [], needsReview: 0 });
  });

  it("returns the last sweep's holds", async () => {
    const held = [{ playlistId: "p", playlistName: "Big", overCap: 26, storageUnavailable: 0, samplePath: null }];
    testDb.insert(schema.jobs).values({
      type: "wishlist_run", status: "done", completedAt: 5,
      result: JSON.stringify({ reconcileHeld: held, reconcileNeedsReview: 1 }),
    }).run();
    expect(await (await app.request("/api/downloads/held")).json()).toEqual({ checkedAt: 5, held, needsReview: 1 });
  });
});

describe("POST /api/downloads/held/release", () => {
  it("re-queues only the selected playlist and queues one wishlist run", async () => {
    const a = seedLost("A", 30);
    const b = seedLost("B", 30);
    const { status, body } = await post("/api/downloads/held/release", { playlists: [{ playlistId: a, count: 30 }] });
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, requeued: 30, changed: [] });
    expect(countStatus(a, "wishlisted")).toBe(30);
    expect(countStatus(b, "done")).toBe(30);
    expect(jobsOf("wishlist_run")).toHaveLength(1);
  });

  it.each([
    [{}],
    [{ playlists: [] }],
    [{ playlists: [{ count: 30 }] }], // missing id must not mean "no playlist"
    [{ playlists: [{ playlistId: "x" }] }],
    [{ playlists: "all" }],
  ])("rejects a malformed selection %j", async (payload) => {
    const a = seedLost("A", 3);
    expect((await post("/api/downloads/held/release", payload)).status).toBe(400);
    expect(countStatus(a, "done")).toBe(3);
  });

  it("changes nothing when Lexicon can't be reached", async () => {
    const a = seedLost("A", 3);
    mockGetTracks.mockRejectedValue(new Error("ECONNREFUSED"));
    expect((await post("/api/downloads/held/release", { playlists: [{ playlistId: a, count: 3 }] })).status).toBe(502);
    expect(countStatus(a, "done")).toBe(3);
  });

  it("changes nothing when the download root is gone", async () => {
    const a = seedLost("A", 3);
    rmSync(root, { recursive: true });
    expect((await post("/api/downloads/held/release", { playlists: [{ playlistId: a, count: 3 }] })).status).toBe(409);
    expect(countStatus(a, "done")).toBe(3);
  });
});

describe("POST /api/playlists/:id/rescan", () => {
  it("holds above the cap and queues a wishlist run so the hold gets listed", async () => {
    const a = seedLost("A", 26);
    const { body } = await post(`/api/playlists/${a}/rescan`);
    expect(body).toMatchObject({ requeuedForDownload: 0, heldForDecision: 26 });
    expect(countStatus(a, "done")).toBe(26);
    expect(jobsOf("wishlist_run")).toHaveLength(1);
  });

  it("still re-queues a few lost files", async () => {
    const a = seedLost("A", 3);
    const { body } = await post(`/api/playlists/${a}/rescan`);
    expect(body).toMatchObject({ requeuedForDownload: 3, heldForDecision: 0 });
    expect(countStatus(a, "wishlisted")).toBe(3);
  });
});
