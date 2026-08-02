import { readFileSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";

const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), "../migrations");

/** Apply migration .sql files in order, up to (excluding) the given prefix. */
function applyMigrations(db: Database.Database, stopBefore?: string) {
  const files = readdirSync(migrationsFolder)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (stopBefore && file.startsWith(stopBefore)) break;
    const sql = readFileSync(join(migrationsFolder, file), "utf8");
    for (const statement of sql.split("--> statement-breakpoint")) {
      const trimmed = statement.trim();
      if (trimmed) db.exec(trimmed);
    }
  }
}

function applyOne(db: Database.Database, prefix: string) {
  const file = readdirSync(migrationsFolder).find(
    (f) => f.startsWith(prefix) && f.endsWith(".sql"),
  );
  if (!file) throw new Error(`No migration with prefix ${prefix}`);
  const sql = readFileSync(join(migrationsFolder, file), "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) {
    const trimmed = statement.trim();
    if (trimmed) db.exec(trimmed);
  }
}

describe("migration 0019: source_meta backfill + rejection context unification", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    applyMigrations(db, "0019");

    // Seed a track (FK target)
    db.prepare(
      `INSERT INTO tracks (id, title, artist, duration_ms, created_at, updated_at)
       VALUES ('t1', 'Title', 'Artist', 1000, 0, 0)`,
    ).run();
  });

  it("backfills source_meta, source_id and source_key from slskd columns", () => {
    db.prepare(
      `INSERT INTO downloads (id, track_id, status, origin, slskd_username, slskd_filename, created_at)
       VALUES ('d1', 't1', 'downloading', 'not_found', 'alice', '@@share\\a\\b.flac', 0)`,
    ).run();

    applyOne(db, "0019");

    const row = db.prepare("SELECT * FROM downloads WHERE id = 'd1'").get() as Record<string, unknown>;
    expect(JSON.parse(row.source_meta as string)).toEqual({
      username: "alice",
      filename: "@@share\\a\\b.flac",
    });
    expect(row.source_id).toBe("soulseek");
    expect(row.source_key).toBe("alice:@@share\\a\\b.flac");
  });

  it("preserves an existing source_id/source_key during backfill", () => {
    db.prepare(
      `INSERT INTO downloads (id, track_id, status, origin, slskd_username, slskd_filename, source_id, source_key, created_at)
       VALUES ('d2', 't1', 'done', 'not_found', 'bob', 'f.mp3', 'soulseek', 'bob:f.mp3', 0)`,
    ).run();

    applyOne(db, "0019");

    const row = db.prepare("SELECT * FROM downloads WHERE id = 'd2'").get() as Record<string, unknown>;
    expect(row.source_id).toBe("soulseek");
    expect(row.source_key).toBe("bob:f.mp3");
    expect(JSON.parse(row.source_meta as string).username).toBe("bob");
  });

  it("leaves rows without slskd columns untouched (local-source downloads)", () => {
    db.prepare(
      `INSERT INTO downloads (id, track_id, status, origin, source_id, source_key, created_at)
       VALUES ('d3', 't1', 'done', 'not_found', 'local:lossless', 'local:lossless:/x.flac', 0)`,
    ).run();

    applyOne(db, "0019");

    const row = db.prepare("SELECT * FROM downloads WHERE id = 'd3'").get() as Record<string, unknown>;
    expect(row.source_meta).toBeNull();
    expect(row.source_id).toBe("local:lossless");
  });

  it("migrates soulseek_download rejections to source_acquisition", () => {
    db.prepare(
      `INSERT INTO rejections (id, track_id, context, file_key, reason, created_at)
       VALUES ('r1', 't1', 'soulseek_download', 'alice:f.flac', 'timeout', 0)`,
    ).run();
    db.prepare(
      `INSERT INTO rejections (id, track_id, context, file_key, reason, created_at)
       VALUES ('r2', 't1', 'source_acquisition', 'local:x:/y.flac', 'validation', 0)`,
    ).run();

    applyOne(db, "0019");

    const rows = db.prepare("SELECT context, file_key FROM rejections ORDER BY file_key").all() as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      { context: "source_acquisition", file_key: "alice:f.flac" },
      { context: "source_acquisition", file_key: "local:x:/y.flac" },
    ]);
  });

  it("0020 drops the legacy slskd columns while preserving the migrated data", () => {
    db.prepare(
      `INSERT INTO downloads (id, track_id, status, origin, slskd_username, slskd_filename, created_at)
       VALUES ('d1', 't1', 'downloading', 'not_found', 'alice', '@@share\\a\\b.flac', 0)`,
    ).run();

    applyOne(db, "0019");
    applyOne(db, "0020");

    const columns = db.prepare("PRAGMA table_info(downloads)").all() as Array<{ name: string }>;
    const names = columns.map((c) => c.name);
    expect(names).not.toContain("slskd_username");
    expect(names).not.toContain("slskd_filename");
    expect(names).not.toContain("soulseek_path");

    const row = db.prepare("SELECT * FROM downloads WHERE id = 'd1'").get() as Record<string, unknown>;
    expect(JSON.parse(row.source_meta as string).username).toBe("alice");
    expect(row.source_key).toBe("alice:@@share\\a\\b.flac");
  });

  it("drops a soulseek_download row that collides with an existing source_acquisition row", () => {
    // Same (track_id, file_key) in both contexts — the unique index on
    // (track_id, context, file_key) would reject a plain UPDATE.
    db.prepare(
      `INSERT INTO rejections (id, track_id, context, file_key, reason, created_at)
       VALUES ('r1', 't1', 'soulseek_download', 'alice:f.flac', 'timeout', 0)`,
    ).run();
    db.prepare(
      `INSERT INTO rejections (id, track_id, context, file_key, reason, created_at)
       VALUES ('r2', 't1', 'source_acquisition', 'alice:f.flac', 'validation', 0)`,
    ).run();

    applyOne(db, "0019");

    const rows = db.prepare("SELECT id, context FROM rejections").all() as Array<Record<string, unknown>>;
    expect(rows).toEqual([{ id: "r2", context: "source_acquisition" }]);
  });
});
