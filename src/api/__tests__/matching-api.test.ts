import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

let testDb: ReturnType<typeof drizzle<typeof schema>>;
let sqlite: InstanceType<typeof Database>;

vi.mock("../../db/client.js", () => ({
  getDb: () => testDb,
}));

vi.mock("../../config.js", () => ({
  loadConfig: () => ({
    spotify: { clientId: "", clientSecret: "", redirectUri: "" },
    lexicon: { url: "http://localhost:48624", downloadRoot: "/tmp" },
    soulseek: { slskdUrl: "http://localhost:5030", slskdApiKey: "test", searchDelayMs: 0, downloadDir: "/tmp" },
    matching: { autoAcceptThreshold: 0.9, reviewThreshold: 0.7 },
    download: { formats: ["flac", "mp3"], minBitrate: 320, concurrency: 2 },
    jobRunner: { pollIntervalMs: 1000 },
  }),
}));

import { createApp } from "../server.js";

function freshDb() {
  sqlite = new Database(":memory:");
  sqlite.pragma("journal_mode = WAL");
  testDb = drizzle(sqlite, { schema });
  migrate(testDb, { migrationsFolder });
}

function insertLabel(overrides: Partial<schema.NewMatchLabel> = {}) {
  const id = crypto.randomUUID();
  testDb
    .insert(schema.matchLabels)
    .values({
      id,
      label: "false_positive",
      context: "post-download",
      expected: JSON.stringify({ title: "Expected Song", artist: "Expected Artist", durationMs: 200_000 }),
      candidate: JSON.stringify({ title: "Wrong Song", artist: "Wrong Artist" }),
      score: 0.4,
      threshold: 0.5,
      source: "backfill",
      createdAt: Date.now(),
      ...overrides,
    })
    .run();
  return id;
}

describe("Matching API", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    freshDb();
    app = createApp();
  });

  afterEach(() => {
    sqlite.close();
  });

  async function get(path: string) {
    const res = await app.request(path);
    return { status: res.status, body: await res.json() };
  }

  async function post(path: string) {
    const res = await app.request(path, { method: "POST" });
    return { status: res.status, body: await res.json() };
  }

  it("GET /api/matching/stats returns label and verify counts", async () => {
    insertLabel();
    insertLabel({ label: "confirmed_good", source: "review" });

    const { status, body } = await get("/api/matching/stats");
    expect(status).toBe(200);
    expect(body.labels).toContainEqual({ label: "false_positive", source: "backfill", count: 1 });
    expect(body.labels).toContainEqual({ label: "confirmed_good", source: "review", count: 1 });
    expect(Array.isArray(body.verify)).toBe(true);
  });

  it("GET /api/matching/labels returns parsed recent labels", async () => {
    insertLabel();

    const { status, body } = await get("/api/matching/labels");
    expect(status).toBe(200);
    expect(body).toHaveLength(1);
    expect(body[0].expected.title).toBe("Expected Song");
    expect(body[0].candidate.artist).toBe("Wrong Artist");
  });

  it("POST /api/matching/eval replays the corpus and reports outcomes", async () => {
    // Obviously-wrong pair: current matcher rejects it → fixed
    insertLabel();
    // Identical pair labeled false positive: matcher still accepts → fooled
    insertLabel({
      candidate: JSON.stringify({ title: "Expected Song", artist: "Expected Artist", durationMs: 200_000 }),
    });
    // Healthy confirmed-good pair → kept
    insertLabel({
      label: "confirmed_good",
      source: "review",
      candidate: JSON.stringify({ title: "Expected Song", artist: "Expected Artist", durationMs: 200_000 }),
    });

    const { status, body } = await post("/api/matching/eval");
    expect(status).toBe(200);
    expect(body.falsePositives.total).toBe(2);
    expect(body.falsePositives.fixed).toBe(1);
    expect(body.falsePositives.fooledCount).toBe(1);
    expect(body.falsePositives.fooled[0].expected).toContain("Expected Artist");
    expect(body.confirmedGood.kept).toBe(1);
    expect(body.confirmedGood.regressedCount).toBe(0);
  });

  it("POST /api/matching/eval with an empty corpus returns zeros", async () => {
    const { status, body } = await post("/api/matching/eval");
    expect(status).toBe(200);
    expect(body.total).toBe(0);
    expect(body.falsePositives.total).toBe(0);
    expect(body.falsePositives.fooledCount).toBe(0);
    expect(body.confirmedGood.regressedCount).toBe(0);
  });
});
