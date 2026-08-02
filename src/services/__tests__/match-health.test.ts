import { describe, it, expect, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";
import {
  revalidateLexiconMatches,
  cleanupSupersededPendingMatches,
  reconcilePlaylistDownloads,
} from "../match-health.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, "../../db/migrations");

let db: ReturnType<typeof drizzle<typeof schema>>;

function seedTrack(): string {
  const id = crypto.randomUUID();
  db.insert(schema.tracks)
    .values({ id, title: "T", artist: "A", durationMs: 200_000 })
    .run();
  return id;
}

function seedMatch(opts: {
  targetId: string;
  targetType?: "lexicon" | "soulseek";
  status?: "pending" | "confirmed" | "rejected";
  sourceId?: string;
}): string {
  const id = crypto.randomUUID();
  db.insert(schema.matches)
    .values({
      id,
      sourceType: "spotify",
      sourceId: opts.sourceId ?? seedTrack(),
      targetType: opts.targetType ?? "lexicon",
      targetId: opts.targetId,
      score: 0.95,
      confidence: "high",
      method: "fuzzy",
      status: opts.status ?? "confirmed",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  return id;
}

function getMatch(id: string) {
  return db.select().from(schema.matches).all().find((m) => m.id === id)!;
}

beforeEach(() => {
  const sqlite = new Database(":memory:");
  db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });
});

describe("revalidateLexiconMatches", () => {
  it("flips confirmed matches with dead targets to pending", () => {
    const stale = seedMatch({ targetId: "5483" });
    const live = seedMatch({ targetId: "3326" });

    const result = revalidateLexiconMatches(db, new Set(["3326", "7984"]));

    expect(result).toEqual({ checked: 2, invalidated: 1 });
    expect(getMatch(stale).status).toBe("pending");
    expect(getMatch(stale).parkedAt).not.toBeNull();
    expect(getMatch(live).status).toBe("confirmed");
  });

  it("does not touch rejected or pending matches", () => {
    const rejected = seedMatch({ targetId: "gone-1", status: "rejected" });
    const pending = seedMatch({ targetId: "gone-2", status: "pending" });

    const result = revalidateLexiconMatches(db, new Set(["3326"]));

    expect(result.invalidated).toBe(0);
    expect(getMatch(rejected).status).toBe("rejected");
    expect(getMatch(pending).status).toBe("pending");
  });

  it("does not touch non-lexicon matches", () => {
    const soulseek = seedMatch({ targetId: "dead-slsk", targetType: "soulseek" });

    const result = revalidateLexiconMatches(db, new Set(["3326"]));

    expect(result).toEqual({ checked: 0, invalidated: 0 });
    expect(getMatch(soulseek).status).toBe("confirmed");
  });

  it("handles numeric-vs-string id comparison", () => {
    // Lexicon returns numeric ids; targetIds are stored as strings
    const live = seedMatch({ targetId: "7984" });

    const result = revalidateLexiconMatches(db, new Set([String(7984)]));

    expect(result.invalidated).toBe(0);
    expect(getMatch(live).status).toBe("confirmed");
  });

  it("no-op on empty matches table", () => {
    expect(revalidateLexiconMatches(db, new Set())).toEqual({
      checked: 0,
      invalidated: 0,
    });
  });
});

describe("cleanupSupersededPendingMatches", () => {
  it("deletes a pending row with a dead target once its source is re-confirmed to a live target", () => {
    const sourceId = seedTrack();
    const phantom = seedMatch({ sourceId, targetId: "5180", status: "pending" });
    seedMatch({ sourceId, targetId: "6727", status: "confirmed" });

    const result = cleanupSupersededPendingMatches(db, new Set(["6727"]));

    expect(result).toEqual({ cleaned: 1 });
    expect(db.select().from(schema.matches).all().find((m) => m.id === phantom)).toBeUndefined();
  });

  it("keeps a pending row with a dead target while its source awaits re-match", () => {
    // Freshly flipped by revalidateLexiconMatches, no confirmed replacement yet
    const pending = seedMatch({ targetId: "5180", status: "pending" });

    const result = cleanupSupersededPendingMatches(db, new Set(["6727"]));

    expect(result).toEqual({ cleaned: 0 });
    expect(getMatch(pending).status).toBe("pending");
  });

  it("keeps a pending row whose target is still live (a genuine review item)", () => {
    const sourceId = seedTrack();
    const genuine = seedMatch({ sourceId, targetId: "6727", status: "pending" });
    seedMatch({ sourceId, targetId: "3326", status: "confirmed" });

    const result = cleanupSupersededPendingMatches(db, new Set(["6727", "3326"]));

    expect(result).toEqual({ cleaned: 0 });
    expect(getMatch(genuine).status).toBe("pending");
  });

  it("does not count a confirmed match to a DEAD target as a replacement", () => {
    const sourceId = seedTrack();
    const pending = seedMatch({ sourceId, targetId: "5180", status: "pending" });
    seedMatch({ sourceId, targetId: "5999", status: "confirmed" }); // also dead

    const result = cleanupSupersededPendingMatches(db, new Set(["6727"]));

    expect(result).toEqual({ cleaned: 0 });
    expect(getMatch(pending).status).toBe("pending");
  });

  it("full invalidate → re-match → cleanup cycle removes the phantom", () => {
    // 1. A confirmed match whose Lexicon target is about to vanish
    const sourceId = seedTrack();
    const stale = seedMatch({ sourceId, targetId: "5180", status: "confirmed" });

    // 2. Revalidation flips it to pending (target 5180 no longer live)
    revalidateLexiconMatches(db, new Set(["6727"]));
    expect(getMatch(stale).status).toBe("pending");

    // 3. Re-match confirms the surviving copy under its new id
    seedMatch({ sourceId, targetId: "6727", status: "confirmed" });

    // 4. Cleanup drops the phantom; the live confirmed match survives
    const result = cleanupSupersededPendingMatches(db, new Set(["6727"]));
    expect(result).toEqual({ cleaned: 1 });

    const remaining = db
      .select()
      .from(schema.matches)
      .all()
      .filter((m) => m.sourceId === sourceId);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].targetId).toBe("6727");
    expect(remaining[0].status).toBe("confirmed");
  });
});

describe("reconcilePlaylistDownloads", () => {
  function seedPlaylist(): string {
    const id = crypto.randomUUID();
    db.insert(schema.playlists).values({ id, name: "PL" }).run();
    return id;
  }

  function seedDone(playlistId: string, sourceId: string, filePath: string): string {
    const id = crypto.randomUUID();
    db.insert(schema.downloads)
      .values({
        id,
        trackId: sourceId,
        playlistId,
        status: "done",
        origin: "not_found",
        filePath,
        completedAt: Date.now(),
        createdAt: Date.now(),
      })
      .run();
    return id;
  }

  function getDownload(id: string) {
    return db.select().from(schema.downloads).all().find((d) => d.id === id)!;
  }

  it("re-queues done rows whose file and Lexicon presence are both gone", () => {
    const playlistId = seedPlaylist();
    const sourceId = seedTrack();
    seedMatch({ sourceId, targetId: "5180", status: "confirmed" }); // dead target
    const dl = seedDone(playlistId, sourceId, "/gone/file.flac");

    const result = reconcilePlaylistDownloads(db, playlistId, new Set(["6727"]), () => false);

    expect(result).toEqual({ requeued: 1, awaitingImport: 0 });
    const row = getDownload(dl);
    expect(row.status).toBe("wishlisted");
    expect(row.wishlistRetries).toBe(0);
    expect(row.nextRetryAt).toBeLessThanOrEqual(Date.now());
    expect(row.filePath).toBeNull();
  });

  it("leaves rows whose file is still on disk (awaiting Lexicon re-import)", () => {
    const playlistId = seedPlaylist();
    const sourceId = seedTrack();
    const dl = seedDone(playlistId, sourceId, "/still/here.flac");

    const result = reconcilePlaylistDownloads(db, playlistId, new Set(), () => true);

    expect(result).toEqual({ requeued: 0, awaitingImport: 1 });
    expect(getDownload(dl).status).toBe("done");
  });

  it("does not touch rows whose track has a live confirmed match", () => {
    const playlistId = seedPlaylist();
    const sourceId = seedTrack();
    seedMatch({ sourceId, targetId: "6727", status: "confirmed" }); // live
    const dl = seedDone(playlistId, sourceId, "/gone/file.flac");

    const result = reconcilePlaylistDownloads(db, playlistId, new Set(["6727"]), () => false);

    expect(result).toEqual({ requeued: 0, awaitingImport: 0 });
    expect(getDownload(dl).status).toBe("done");
  });

  it("scopes to the given playlist only", () => {
    const target = seedPlaylist();
    const other = seedPlaylist();
    const s1 = seedTrack();
    const s2 = seedTrack();
    seedDone(target, s1, "/gone/a.flac");
    const otherDl = seedDone(other, s2, "/gone/b.flac");

    const result = reconcilePlaylistDownloads(db, target, new Set(), () => false);

    expect(result.requeued).toBe(1);
    expect(getDownload(otherDl).status).toBe("done");
  });

  it("sweeps every playlist library-wide when playlistId is omitted (bg68)", () => {
    const p1 = seedPlaylist();
    const p2 = seedPlaylist();
    const s1 = seedTrack();
    const s2 = seedTrack();
    seedMatch({ sourceId: s1, targetId: "6727", status: "confirmed" }); // live — untouched
    const dl1 = seedDone(p1, s1, "/gone/a.flac");
    const dl2 = seedDone(p2, s2, "/gone/b.flac"); // no match at all — dead

    const result = reconcilePlaylistDownloads(db, undefined, new Set(["6727"]), () => false);

    expect(result).toEqual({ requeued: 1, awaitingImport: 0 });
    expect(getDownload(dl1).status).toBe("done");
    expect(getDownload(dl2).status).toBe("wishlisted");
  });
});
