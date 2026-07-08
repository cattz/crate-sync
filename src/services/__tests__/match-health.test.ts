import { describe, it, expect, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

import * as schema from "../../db/schema.js";
import { revalidateLexiconMatches } from "../match-health.js";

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
}): string {
  const id = crypto.randomUUID();
  db.insert(schema.matches)
    .values({
      id,
      sourceType: "spotify",
      sourceId: seedTrack(),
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
