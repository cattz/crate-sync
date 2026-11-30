import { describe, it, expect, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";
import {
  versionMismatch,
  isRequestedVersion,
  foundTitle,
  markStandIns,
  detectArrivals,
  moveArrivedMatches,
  scheduleUpgradeSearches,
  hasUpgradeWork,
} from "../version-upgrade.js";
import { findReusableDownloadRow } from "../../jobs/handlers/search.js";

const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const cfg = { intervalHours: 168, maxRetries: 13 };
const WEEK = 168 * 3600_000;

let db: ReturnType<typeof drizzle<typeof schema>>;

function seedTrack(title: string, isrc?: string): string {
  const id = crypto.randomUUID();
  db.insert(schema.tracks).values({ id, title, artist: "Pryda", durationMs: 200_000, isrc }).run();
  return id;
}

function seedPlaylist(): string {
  const id = crypto.randomUUID();
  db.insert(schema.playlists).values({ id, spotifyId: `sp-${id}`, name: "PL" }).run();
  return id;
}

function seedDone(trackId: string, playlistId: string, tagTitle: string, file: string, createdAt = Date.now()): string {
  const id = crypto.randomUUID();
  db.insert(schema.downloads)
    .values({
      id,
      trackId,
      playlistId,
      status: "done",
      origin: "not_found",
      filePath: `/Incoming/PL/${file}`,
      verifyDetail: JSON.stringify({ tags: { title: tagTitle, artist: "Pryda" } }),
      createdAt,
    })
    .run();
  return id;
}

function dl(id: string) {
  return db.select().from(schema.downloads).where(eq(schema.downloads.id, id)).get()!;
}

function seedConfirmed(trackId: string, targetId: string): string {
  const id = crypto.randomUUID();
  db.insert(schema.matches)
    .values({
      id,
      sourceType: "spotify",
      sourceId: trackId,
      targetType: "lexicon",
      targetId,
      score: 1,
      confidence: "high",
      method: "placed",
      status: "confirmed",
    })
    .run();
  return id;
}

beforeEach(() => {
  db = drizzle(new Database(":memory:"), { schema });
  migrate(db, { migrationsFolder });
});

describe("version helpers", () => {
  it("flags another version, not the same one under another name", () => {
    expect(versionMismatch("Aftermath", "Aftermath (Extended Mix)")).toMatchObject({ expected: "", found: "extended" });
    expect(versionMismatch("Phantom Pt II - Soulwax Remix", "Phantom, Part 2")).toMatchObject({ expected: "remix" });
    expect(versionMismatch("House Music Machine", "House Music Machine (Original Mix)")).toBeNull();
    expect(versionMismatch("Changes", "Changes - 2015 Remaster")).toBeNull();
  });

  it("strict search accepts only the requested version", () => {
    expect(isRequestedVersion("Aftermath", "01 - Pryda - Aftermath")).toBe(true);
    expect(isRequestedVersion("Aftermath", "Pryda - Aftermath (Extended Mix)")).toBe(false);
    expect(isRequestedVersion("Blind - Radio Edit", "Hercules & Love Affair - Blind (Radio Edit)")).toBe(true);
  });

  it("reads the found title from tags, then the winner; never the Spotify-built file name", () => {
    expect(foundTitle({ verifyDetail: JSON.stringify({ tags: { title: "A (Dub)" }, winner: { title: "W" } }) })).toBe("A (Dub)");
    expect(foundTitle({ verifyDetail: JSON.stringify({ winner: { title: "W" } }) })).toBe("W");
    expect(foundTitle({ verifyDetail: null })).toBe("");
  });
});

describe("stand-in lifecycle", () => {
  it("flags a stand-in, spreads its first search, skips ISRC-equal files", async () => {
    const pl = seedPlaylist();
    const standIn = seedDone(seedTrack("Aftermath"), pl, "Aftermath (Extended Mix)", "Pryda - Aftermath.mp3");
    const sameRec = seedDone(seedTrack("RATATA", "USAT21234567"), pl, "RATATA (Dirty Radio Edit)", "RATATA.mp3");
    const fine = seedDone(seedTrack("Pogo"), pl, "Pogo", "Pogo.mp3");

    const n = await markStandIns(db, cfg, {
      now: 1000,
      random: () => 0.5,
      readIsrc: async (p) => (p.endsWith("RATATA.mp3") ? ["USAT21234567"] : []),
    });

    expect(n).toBe(1);
    expect(dl(standIn)).toMatchObject({ upgrade: "searching", upgradeRetries: 0, upgradeNextAt: 1000 + WEEK / 2 });
    expect(JSON.parse(dl(standIn).upgradeDetail!)).toMatchObject({ expected: "", found: "extended" });
    expect(dl(sameRec).upgrade).toBe("skipped");
    expect(dl(fine).upgrade).toBeNull();

    // Idempotent: a second sweep changes nothing
    expect(await markStandIns(db, cfg, { now: 2000, readIsrc: async () => [] })).toBe(0);
  });

  it("queues weekly version-strict searches and gives up after maxRetries", async () => {
    const pl = seedPlaylist();
    const track = seedTrack("Aftermath");
    const standIn = seedDone(track, pl, "Aftermath (Extended Mix)", "Pryda - Aftermath.mp3");
    await markStandIns(db, cfg, { now: 0, random: () => 0, readIsrc: async () => [] });

    expect(scheduleUpgradeSearches(db, cfg, 10)).toEqual({ searches: 1, gaveUp: 0 });
    const job = db.select().from(schema.jobs).get()!;
    expect(job.priority).toBe(1);
    expect(JSON.parse(job.payload!)).toMatchObject({ trackId: track, upgradeOf: standIn, title: "Aftermath" });
    expect(dl(standIn)).toMatchObject({ upgradeRetries: 1, upgradeNextAt: 10 + WEEK });

    // Not due yet; and an open search for the track isn't duplicated
    expect(scheduleUpgradeSearches(db, cfg, 20)).toEqual({ searches: 0, gaveUp: 0 });
    expect(scheduleUpgradeSearches(db, cfg, 10 + WEEK)).toEqual({ searches: 0, gaveUp: 0 });
    expect(db.select().from(schema.jobs).all()).toHaveLength(1);

    db.update(schema.downloads).set({ upgradeRetries: 13, upgradeNextAt: 0 }).where(eq(schema.downloads.id, standIn)).run();
    expect(scheduleUpgradeSearches(db, cfg, 10 + 3 * WEEK)).toEqual({ searches: 0, gaveUp: 1 });
    expect(dl(standIn).upgrade).toBe("gave_up");
  });

  it("keeps both files and moves the playlist match once Lexicon has the requested version", async () => {
    const pl = seedPlaylist();
    const track = seedTrack("Aftermath");
    const standIn = seedDone(track, pl, "Aftermath (Extended Mix)", "Pryda - Aftermath.mp3", 1);
    const match = seedConfirmed(track, "lex-standin");
    await markStandIns(db, cfg, { readIsrc: async () => [] });

    // The stand-in row is never reused by a later placement for the pair
    expect(findReusableDownloadRow(db, track, pl, { includeDone: true })).toBeUndefined();

    // The strict search placed the requested version next to it
    const right = seedDone(track, pl, "Aftermath", "Pryda - Aftermath (2).mp3", 2);
    expect(detectArrivals(db)).toBe(1);
    expect(dl(standIn).upgrade).toBe("arrived");

    const lexicon = [
      { id: "lex-standin", filePath: "/Volumes/Macintosh HD/Incoming/PL/Pryda - Aftermath.mp3" },
    ];
    expect(moveArrivedMatches(db, lexicon)).toBe(0); // not imported yet
    lexicon.push({ id: "lex-right", filePath: "/Incoming/PL/Pryda - Aftermath (2).mp3" });
    expect(moveArrivedMatches(db, lexicon)).toBe(1);

    const m = db.select().from(schema.matches).where(eq(schema.matches.id, match)).get()!;
    expect(m).toMatchObject({ targetId: "lex-right", status: "confirmed", method: "placed" });
    expect(dl(standIn)).toMatchObject({ upgrade: "replaced", status: "done" });
    expect(JSON.parse(dl(standIn).upgradeDetail!)).toMatchObject({ arrivedId: right, lexiconId: "lex-right" });
    expect(dl(right).status).toBe("done");
  });

  it("leaves a match set by hand to another Lexicon track alone", async () => {
    const pl = seedPlaylist();
    const track = seedTrack("Aftermath");
    const standIn = seedDone(track, pl, "Aftermath (Extended Mix)", "Pryda - Aftermath.mp3", 1);
    const match = seedConfirmed(track, "lex-hand-picked");
    await markStandIns(db, cfg, { readIsrc: async () => [] });
    seedDone(track, pl, "Aftermath", "Pryda - Aftermath (2).mp3", 2);
    detectArrivals(db);

    moveArrivedMatches(db, [{ id: "lex-right", filePath: "/Volumes/X/Incoming/PL/Pryda - Aftermath (2).mp3" }]);

    expect(db.select().from(schema.matches).where(eq(schema.matches.id, match)).get()!.targetId).toBe("lex-hand-picked");
    expect(dl(standIn).upgrade).toBe("replaced");
  });

  it("does not count the same file, or a row without tag evidence, as the requested version", async () => {
    const pl = seedPlaylist();
    const track = seedTrack("Got To Release");
    const standIn = seedDone(track, pl, "Got To Release [Club Mix]", "Got To Release.mp3", 1);
    await markStandIns(db, cfg, { readIsrc: async () => [] });
    // Same file, recorded twice
    seedDone(track, pl, "Got To Release", "Got To Release.mp3", 2);
    // Other file, but validation kept no tags/winner: its name is just the Spotify title
    db.insert(schema.downloads)
      .values({ trackId: track, playlistId: pl, status: "done", origin: "not_found", filePath: "/Incoming/Other/Got To Release.mp3" })
      .run();

    expect(detectArrivals(db)).toBe(0);
    expect(dl(standIn).upgrade).toBe("searching");
  });

  it("waits for lexicon_match when the track has no confirmed match (never confirms past Review)", async () => {
    const pl = seedPlaylist();
    const track = seedTrack("Aftermath");
    const standIn = seedDone(track, pl, "Aftermath (Extended Mix)", "Pryda - Aftermath.mp3", 1);
    await markStandIns(db, cfg, { readIsrc: async () => [] });
    seedDone(track, pl, "Aftermath", "Pryda - Aftermath (2).mp3", 2);
    detectArrivals(db);

    expect(moveArrivedMatches(db, [{ id: "lex-right", filePath: "/Incoming/PL/Pryda - Aftermath (2).mp3" }])).toBe(0);
    expect(db.select().from(schema.matches).all()).toHaveLength(0);
    expect(dl(standIn).upgrade).toBe("arrived");
  });

  it("tells apart the same file name in two playlist folders", async () => {
    const a = seedPlaylist();
    const track = seedTrack("Dance On - Radio-Edit");
    const standIn = seedDone(track, a, "Dance On (Club Mix)", "Valmer - Dance On - Radio-Edit.mp3", 1);
    seedConfirmed(track, "lex-standin");
    await markStandIns(db, cfg, { readIsrc: async () => [] });
    const right = crypto.randomUUID();
    db.insert(schema.downloads)
      .values({
        id: right, trackId: track, playlistId: seedPlaylist(), status: "done", origin: "not_found",
        filePath: "/Incoming/Other/Valmer - Dance On - Radio-Edit.mp3",
        verifyDetail: JSON.stringify({ tags: { title: "Dance On (Radio Edit)" } }), createdAt: 2,
      })
      .run();
    detectArrivals(db);

    moveArrivedMatches(db, [
      { id: "lex-standin", filePath: "/Incoming/PL/Valmer - Dance On - Radio-Edit.mp3" },
      { id: "lex-right", filePath: "/Incoming/Other/Valmer - Dance On - Radio-Edit.mp3" },
    ]);

    expect(JSON.parse(dl(standIn).upgradeDetail!)).toMatchObject({ arrivedId: right, lexiconId: "lex-right" });
    expect(db.select().from(schema.matches).get()!.targetId).toBe("lex-right");
  });

  it("goes back to searching when the arrived download disappears", async () => {
    const pl = seedPlaylist();
    const track = seedTrack("Aftermath");
    const standIn = seedDone(track, pl, "Aftermath (Extended Mix)", "Pryda - Aftermath.mp3", 1);
    await markStandIns(db, cfg, { readIsrc: async () => [] });
    const right = seedDone(track, pl, "Aftermath", "Pryda - Aftermath (2).mp3", 2);
    detectArrivals(db);
    db.delete(schema.downloads).where(eq(schema.downloads.id, right)).run();

    moveArrivedMatches(db, []);

    expect(dl(standIn).upgrade).toBe("searching");
  });

  it("asks for a wishlist run when a stand-in search is due or an arrival waits", async () => {
    const pl = seedPlaylist();
    const track = seedTrack("Aftermath");
    const standIn = seedDone(track, pl, "Aftermath (Extended Mix)", "Pryda - Aftermath.mp3", 1);
    expect(hasUpgradeWork(db, 0)).toBe(false);

    await markStandIns(db, cfg, { now: 0, random: () => 0.5, readIsrc: async () => [] });
    expect(hasUpgradeWork(db, WEEK / 4)).toBe(false);
    expect(hasUpgradeWork(db, WEEK)).toBe(true);

    db.update(schema.downloads).set({ upgrade: "arrived" }).where(eq(schema.downloads.id, standIn)).run();
    expect(hasUpgradeWork(db, 0)).toBe(true);

    db.update(schema.downloads).set({ upgrade: "replaced" }).where(eq(schema.downloads.id, standIn)).run();
    expect(hasUpgradeWork(db, WEEK)).toBe(false);
  });
});
