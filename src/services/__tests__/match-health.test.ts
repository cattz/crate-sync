import { describe, it, expect, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";
import {
  revalidateLexiconMatches,
  cleanupSupersededPendingMatches,
  reconcilePlaylistDownloads,
  releaseHeldRequeues,
  latestHeldReport,
  hasHeldDownloads,
  heldRequeueFlags,
  DEFAULT_MAX_REQUEUE_PER_SWEEP,
  type ReconcileOptions,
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
  // Storage is mounted; only the files themselves are gone.
  const GONE: ReconcileOptions = { fileExists: () => false, storageAvailable: () => true };

  function seedPlaylist(name = "PL"): string {
    const id = crypto.randomUUID();
    db.insert(schema.playlists).values({ id, name }).run();
    return id;
  }

  function seedDone(playlistId: string | null, sourceId: string, filePath: string | null): string {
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

    const result = reconcilePlaylistDownloads(db, playlistId, new Set(["6727"]), GONE);

    expect(result).toMatchObject({ requeued: 1, awaitingImport: 0 });
    const row = getDownload(dl);
    expect(row.status).toBe("wishlisted");
    expect(row.wishlistRetries).toBe(0);
    expect(row.nextRetryAt).toBeLessThanOrEqual(Date.now());
    expect(row.filePath).toBe("/gone/file.flac"); // evidence kept (bg91)
  });

  it("leaves rows whose file is still on disk (awaiting Lexicon re-import)", () => {
    const playlistId = seedPlaylist();
    const sourceId = seedTrack();
    const dl = seedDone(playlistId, sourceId, "/still/here.flac");

    const result = reconcilePlaylistDownloads(db, playlistId, new Set(), { ...GONE, fileExists: () => true });

    expect(result).toMatchObject({ requeued: 0, awaitingImport: 1 });
    expect(getDownload(dl).status).toBe("done");
  });

  it("does not touch rows whose track has a live confirmed match", () => {
    const playlistId = seedPlaylist();
    const sourceId = seedTrack();
    seedMatch({ sourceId, targetId: "6727", status: "confirmed" }); // live
    const dl = seedDone(playlistId, sourceId, "/gone/file.flac");

    const result = reconcilePlaylistDownloads(db, playlistId, new Set(["6727"]), GONE);

    expect(result).toMatchObject({ requeued: 0, awaitingImport: 0 });
    expect(getDownload(dl).status).toBe("done");
  });

  it("scopes to the given playlist only", () => {
    const target = seedPlaylist();
    const other = seedPlaylist();
    const s1 = seedTrack();
    const s2 = seedTrack();
    seedDone(target, s1, "/gone/a.flac");
    const otherDl = seedDone(other, s2, "/gone/b.flac");

    const result = reconcilePlaylistDownloads(db, target, new Set(), GONE);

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

    const result = reconcilePlaylistDownloads(db, undefined, new Set(["6727"]), GONE);

    expect(result).toMatchObject({ requeued: 1, awaitingImport: 0 });
    expect(getDownload(dl1).status).toBe("done");
    expect(getDownload(dl2).status).toBe("wishlisted");
  });

  // --- Mass re-queue guard (bg91) ---------------------------------------

  function seedLost(n: number, playlistId: string | null, folder = "/root/PL"): string[] {
    return Array.from({ length: n }, (_, i) => seedDone(playlistId, seedTrack(), `${folder}/A - T${i}.flac`));
  }

  function statuses(ids: string[]) {
    return [...new Set(ids.map((id) => getDownload(id).status))];
  }

  describe("cap", () => {
    it("defaults to 25", () => {
      expect(DEFAULT_MAX_REQUEUE_PER_SWEEP).toBe(25);
    });

    it("re-queues everything at exactly the cap", () => {
      const ids = seedLost(25, seedPlaylist());
      const result = reconcilePlaylistDownloads(db, undefined, new Set(), GONE);
      expect(result.requeued).toBe(25);
      expect(result.held).toEqual([]);
      expect(statuses(ids)).toEqual(["wishlisted"]);
    });

    it("re-queues NOTHING one above the cap, and leaves the rows untouched", () => {
      const pl = seedPlaylist("Big");
      const ids = seedLost(26, pl);
      const before = ids.map(getDownload);

      const result = reconcilePlaylistDownloads(db, undefined, new Set(), GONE);

      expect(result.requeued).toBe(0);
      expect(result.held).toEqual([
        { playlistId: pl, playlistName: "Big", overCap: 26, storageUnavailable: 0, samplePath: "/root/PL/A - T0.flac" },
      ]);
      expect(ids.map(getDownload)).toEqual(before);
    });

    it("counts the whole run, not each playlist", () => {
      const a = seedLost(13, seedPlaylist("A"));
      const b = seedLost(13, seedPlaylist("B"));
      const result = reconcilePlaylistDownloads(db, undefined, new Set(), GONE);
      expect(result.requeued).toBe(0);
      expect(result.held.map((h) => [h.playlistName, h.overCap])).toEqual([["A", 13], ["B", 13]]);
      expect(statuses([...a, ...b])).toEqual(["done"]);
    });

    it("applies to a single-playlist Re-scan too", () => {
      const pl = seedPlaylist();
      const ids = seedLost(26, pl);
      expect(reconcilePlaylistDownloads(db, pl, new Set(), GONE).requeued).toBe(0);
      expect(statuses(ids)).toEqual(["done"]);
    });

    it("honours a configured cap, including 0 (always ask)", () => {
      const ids = seedLost(1, seedPlaylist());
      expect(reconcilePlaylistDownloads(db, undefined, new Set(), { ...GONE, maxRequeue: 0 }).requeued).toBe(0);
      expect(statuses(ids)).toEqual(["done"]);
      expect(reconcilePlaylistDownloads(db, undefined, new Set(), { ...GONE, maxRequeue: 1 }).requeued).toBe(1);
    });

    it("all files gone while Lexicon returns no tracks: holds instead of re-downloading the library", () => {
      const pl = seedPlaylist();
      const ids = Array.from({ length: 40 }, (_, i) => {
        const src = seedTrack();
        seedMatch({ sourceId: src, targetId: String(i) });
        return seedDone(pl, src, `/root/PL/${i}.flac`);
      });
      const result = reconcilePlaylistDownloads(db, undefined, new Set(), GONE);
      expect(result.requeued).toBe(0);
      expect(statuses(ids)).toEqual(["done"]);
    });

    it("groups rows without a playlist", () => {
      seedLost(26, null);
      const { held } = reconcilePlaylistDownloads(db, undefined, new Set(), GONE);
      expect(held).toMatchObject([{ playlistId: null, playlistName: null, overCap: 26 }]);
    });
  });

  describe("storage unavailable", () => {
    it("root unmounted: holds even one row", () => {
      const pl = seedPlaylist();
      const ids = seedLost(1, pl);
      const result = reconcilePlaylistDownloads(db, undefined, new Set(), {
        downloadRoot: "/root", fileExists: () => false, storageAvailable: (d) => d !== "/root",
      });
      expect(result).toMatchObject({ requeued: 0, held: [{ playlistId: pl, overCap: 0, storageUnavailable: 1 }] });
      expect(statuses(ids)).toEqual(["done"]);
    });

    it("root unmounted: holds rows without a recorded path too", () => {
      const dl = seedDone(seedPlaylist(), seedTrack(), null);
      const result = reconcilePlaylistDownloads(db, undefined, new Set(), {
        downloadRoot: "/root", fileExists: () => false, storageAvailable: () => false,
      });
      expect(result.requeued).toBe(0);
      expect(getDownload(dl).status).toBe("done");
    });

    it("missing playlist folder: holds its rows, others still re-queue", () => {
      const gone = seedLost(2, seedPlaylist("Gone"), "/root/Gone");
      const ok = seedLost(2, seedPlaylist("OK"), "/root/OK");
      const result = reconcilePlaylistDownloads(db, undefined, new Set(), {
        downloadRoot: "/root", fileExists: () => false, storageAvailable: (d) => d !== "/root/Gone",
      });
      expect(result.requeued).toBe(2);
      expect(result.held).toMatchObject([{ playlistName: "Gone", storageUnavailable: 2, overCap: 0 }]);
      expect(statuses(gone)).toEqual(["done"]);
      expect(statuses(ok)).toEqual(["wishlisted"]);
    });

    it("rows with no recorded path re-queue while the root is there", () => {
      const dl = seedDone(seedPlaylist(), seedTrack(), null);
      expect(reconcilePlaylistDownloads(db, undefined, new Set(), GONE).requeued).toBe(1);
      expect(getDownload(dl).status).toBe("wishlisted");
    });

    it("checks the real filesystem: an empty root is unavailable, an emptied folder is not", () => {
      const root = mkdtempSync(join(tmpdir(), "bg91-"));
      try {
        writeFileSync(join(root, ".DS_Store"), "");
        const dl = seedDone(seedPlaylist(), seedTrack(), null);
        expect(reconcilePlaylistDownloads(db, undefined, new Set(), { downloadRoot: root }).requeued).toBe(0);
        expect(getDownload(dl).status).toBe("done");

        mkdirSync(join(root, "PL"));
        const [lost] = seedLost(1, seedPlaylist(), join(root, "PL"));
        expect(reconcilePlaylistDownloads(db, undefined, new Set(), { downloadRoot: root }).requeued).toBe(2);
        expect(getDownload(lost).status).toBe("wishlisted");
      } finally {
        rmSync(root, { recursive: true });
      }
    });
  });

  describe("Lexicon already lists the track", () => {
    it("pending match on a live track: needs review, not re-queued", () => {
      const src = seedTrack();
      seedMatch({ sourceId: src, targetId: "77", status: "pending" });
      const dl = seedDone(seedPlaylist(), src, "/root/PL/x.flac");
      expect(reconcilePlaylistDownloads(db, undefined, new Set(["77"]), GONE)).toMatchObject({ requeued: 0, needsReview: 1, held: [] });
      expect(getDownload(dl).status).toBe("done");
    });

    it("pending match on a dead track is no evidence", () => {
      const src = seedTrack();
      seedMatch({ sourceId: src, targetId: "77", status: "pending" });
      seedDone(seedPlaylist(), src, "/root/PL/x.flac");
      expect(reconcilePlaylistDownloads(db, undefined, new Set(["1"]), GONE).requeued).toBe(1);
    });

    it("same folder + file in Lexicon, whatever the volume prefix, case or unicode form", () => {
      const dl = seedDone(seedPlaylist(), seedTrack(), "/root/PL/Beyonc\u00e9 - X.flac");
      const result = reconcilePlaylistDownloads(db, undefined, new Set(["9"]), {
        ...GONE, lexiconTracks: [{ id: "9", filePath: "/Volumes/Macintosh HD/root/pl/Beyonce\u0301 - X.flac" }],
      });
      expect(result).toMatchObject({ requeued: 0, needsReview: 1 });
      expect(getDownload(dl).status).toBe("done");
    });

    it("a rejected match on that Lexicon track doesn't block the re-download", () => {
      const src = seedTrack();
      seedMatch({ sourceId: src, targetId: "9", status: "rejected" });
      seedDone(seedPlaylist(), src, "/root/PL/x.flac");
      const result = reconcilePlaylistDownloads(db, undefined, new Set(["9"]), {
        ...GONE, lexiconTracks: [{ id: "9", filePath: "/root/PL/x.flac" }],
      });
      expect(result).toMatchObject({ requeued: 1, needsReview: 0 });
    });

    it("review rows don't count towards the cap", () => {
      const pl = seedPlaylist();
      seedLost(25, pl);
      const src = seedTrack();
      seedMatch({ sourceId: src, targetId: "77", status: "pending" });
      seedDone(pl, src, "/root/PL/x.flac");
      expect(reconcilePlaylistDownloads(db, undefined, new Set(["77"]), GONE)).toMatchObject({ requeued: 25, needsReview: 1 });
    });
  });

  describe("releaseHeldRequeues", () => {
    it("re-queues only the selected playlists, past the cap, keeping paths", () => {
      const a = seedPlaylist("A");
      const b = seedPlaylist("B");
      const inA = seedLost(30, a);
      const inB = seedLost(30, b);
      const result = releaseHeldRequeues(db, [{ playlistId: a, count: 30 }], new Set(), GONE);
      expect(result).toEqual({ requeued: 30, changed: [], rootUnavailable: false });
      expect(statuses(inA)).toEqual(["wishlisted"]);
      expect(getDownload(inA[0]).filePath).toBe("/root/PL/A - T0.flac");
      expect(statuses(inB)).toEqual(["done"]);
    });

    it("releases rows held for a missing folder, and rows without a playlist", () => {
      const ids = seedLost(2, null, "/root/Gone");
      const other = seedLost(1, seedPlaylist());
      const result = releaseHeldRequeues(db, [{ playlistId: null, count: 2 }], new Set(), {
        downloadRoot: "/root", fileExists: () => false, storageAvailable: (d) => d === "/root",
      });
      expect(result.requeued).toBe(2);
      expect(statuses(ids)).toEqual(["wishlisted"]);
      expect(statuses(other)).toEqual(["done"]);
    });

    it("skips files that came back and tracks Lexicon now has", () => {
      const pl = seedPlaylist();
      const [back, lost] = seedLost(2, pl);
      const src = seedTrack();
      seedMatch({ sourceId: src, targetId: "5" });
      const matched = seedDone(pl, src, "/root/PL/m.flac");
      const result = releaseHeldRequeues(db, [{ playlistId: pl, count: 3 }], new Set(["5"]), {
        ...GONE, fileExists: (p) => p === getDownload(back).filePath,
      });
      expect(result.requeued).toBe(1);
      expect([back, lost, matched].map((id) => getDownload(id).status)).toEqual(["done", "wishlisted", "done"]);
    });

    it("refuses a playlist that lost more files than were confirmed", () => {
      const pl = seedPlaylist();
      const ids = seedLost(30, pl);
      const result = releaseHeldRequeues(db, [{ playlistId: pl, count: 3 }], new Set(), GONE);
      expect(result).toEqual({ requeued: 0, changed: [pl], rootUnavailable: false });
      expect(statuses(ids)).toEqual(["done"]);
    });

    it("refuses while the download root is unavailable", () => {
      const pl = seedPlaylist();
      const ids = seedLost(2, pl);
      const result = releaseHeldRequeues(db, [{ playlistId: pl, count: 2 }], new Set(), {
        downloadRoot: "/root", fileExists: () => false, storageAvailable: () => false,
      });
      expect(result).toEqual({ requeued: 0, changed: [], rootUnavailable: true });
      expect(statuses(ids)).toEqual(["done"]);
    });

    it("an empty selection does nothing", () => {
      const ids = seedLost(2, seedPlaylist());
      expect(releaseHeldRequeues(db, [], new Set(), GONE).requeued).toBe(0);
      expect(statuses(ids)).toEqual(["done"]);
    });
  });
});

describe("held report", () => {
  const HELD = { playlistId: "p", playlistName: "Big", overCap: 26, storageUnavailable: 2, samplePath: null };

  function seedRun(completedAt: number, result: unknown, status: "done" | "failed" = "done") {
    db.insert(schema.jobs).values({ type: "wishlist_run", status, completedAt, result: JSON.stringify(result) }).run();
  }

  it("is null before any sweep ran", () => {
    expect(latestHeldReport(db)).toBeNull();
    expect(hasHeldDownloads(db)).toBe(false);
    expect(heldRequeueFlags(null)).toEqual([]);
  });

  it("reads the newest run whose sweep ran, ignoring runs that skipped it", () => {
    seedRun(1, { reconcileHeld: [], reconcileNeedsReview: 0 });
    seedRun(2, { reconcileHeld: [HELD], reconcileNeedsReview: 4 });
    seedRun(3, { searchesCreated: 0 }); // Lexicon was unreachable
    expect(latestHeldReport(db)).toEqual({ checkedAt: 2, held: [HELD], needsReview: 4 });
    expect(hasHeldDownloads(db)).toBe(true);
  });

  it("clears once a later sweep holds nothing", () => {
    seedRun(1, { reconcileHeld: [HELD], reconcileNeedsReview: 4 });
    seedRun(2, { reconcileHeld: [], reconcileNeedsReview: 0 });
    expect(hasHeldDownloads(db)).toBe(false);
    expect(heldRequeueFlags(latestHeldReport(db))).toEqual([]);
  });

  it("flags held as CRITICAL and match reviews as WARN", () => {
    const flags = heldRequeueFlags({ checkedAt: 2, held: [HELD], needsReview: 4 });
    expect(flags.map((f) => f.level)).toEqual(["CRITICAL", "WARN"]);
    expect(flags[0].message).toContain("28");
    expect(flags[1].message).toContain("4");
  });
});
