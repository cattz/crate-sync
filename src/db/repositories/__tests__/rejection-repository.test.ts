import { describe, it, expect, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import * as schema from "../../schema.js";
import { DrizzleRejectionRepository } from "../rejection-repository.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../migrations");

let db: ReturnType<typeof drizzle<typeof schema>>;
let repo: DrizzleRejectionRepository;

const TRACK_ID = "track-1";

function seedTrack(id = TRACK_ID) {
  db.insert(schema.tracks)
    .values({
      id,
      title: "Test Title",
      artist: "Test Artist",
      durationMs: 240_000,
    })
    .run();
}

beforeEach(() => {
  const sqlite = new Database(":memory:");
  db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });
  repo = new DrizzleRejectionRepository(db);
  seedTrack();
});

describe("DrizzleRejectionRepository", () => {
  it("permanent rejection (no expiry) is always returned", () => {
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "user1:file.flac",
      reason: "validation_failed",
    });

    const keys = repo.findFileKeysByTrackAndContext(TRACK_ID, "soulseek_download");
    expect(keys.has("user1:file.flac")).toBe(true);
    expect(repo.findReason(TRACK_ID, "soulseek_download", "user1:file.flac")).toBe(
      "validation_failed",
    );
  });

  it("transient rejection with future expiry is returned", () => {
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "user1:file.flac",
      reason: "timeout",
      expiresAt: Date.now() + 3600_000,
    });

    const keys = repo.findFileKeysByTrackAndContext(TRACK_ID, "soulseek_download");
    expect(keys.has("user1:file.flac")).toBe(true);
  });

  it("expired transient rejection is excluded — candidate eligible again", () => {
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "user1:file.flac",
      reason: "timeout",
      expiresAt: Date.now() - 1000,
    });

    const keys = repo.findFileKeysByTrackAndContext(TRACK_ID, "soulseek_download");
    expect(keys.has("user1:file.flac")).toBe(false);
    expect(repo.findReason(TRACK_ID, "soulseek_download", "user1:file.flac")).toBeNull();
  });

  it("mixes correctly: permanent stays, expired cooldown drops", () => {
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "permanent:file.flac",
      reason: "wrong_track",
    });
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "cooled:file.flac",
      reason: "timeout",
      expiresAt: Date.now() - 1,
    });
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "cooling:file.flac",
      reason: "timeout",
      expiresAt: Date.now() + 60_000,
    });

    const keys = repo.findFileKeysByTrackAndContext(TRACK_ID, "soulseek_download");
    expect(keys).toEqual(new Set(["permanent:file.flac", "cooling:file.flac"]));
  });

  it("upsert refreshes reason and expiry for an existing key", () => {
    // Expired cooldown — currently invisible
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "user1:file.flac",
      reason: "old timeout",
      expiresAt: Date.now() - 1000,
    });
    expect(
      repo.findFileKeysByTrackAndContext(TRACK_ID, "soulseek_download").size,
    ).toBe(0);

    // A new timeout re-records the same key with a fresh cooldown
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "user1:file.flac",
      reason: "new timeout",
      expiresAt: Date.now() + 3600_000,
    });

    const keys = repo.findFileKeysByTrackAndContext(TRACK_ID, "soulseek_download");
    expect(keys.has("user1:file.flac")).toBe(true);
    expect(repo.findReason(TRACK_ID, "soulseek_download", "user1:file.flac")).toBe(
      "new timeout",
    );
    // Still a single row (upsert, not duplicate)
    expect(db.select().from(schema.rejections).all().length).toBe(1);
  });

  it("upsert can promote a transient rejection to permanent", () => {
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "user1:file.flac",
      reason: "timeout",
      expiresAt: Date.now() + 3600_000,
    });
    // Later the file downloads but fails validation → permanent
    repo.insert({
      trackId: TRACK_ID,
      context: "soulseek_download",
      fileKey: "user1:file.flac",
      reason: "validation_failed",
    });

    const row = db.select().from(schema.rejections).all()[0];
    expect(row.reason).toBe("validation_failed");
    expect(row.expiresAt).toBeNull();
  });

  it("contexts are isolated", () => {
    repo.insert({
      trackId: TRACK_ID,
      context: "source_acquisition",
      fileKey: "local:file.flac",
      reason: "user_rejected",
    });

    const keys = repo.findFileKeysByTrackAndContext(TRACK_ID, "soulseek_download");
    expect(keys.size).toBe(0);
  });
});
