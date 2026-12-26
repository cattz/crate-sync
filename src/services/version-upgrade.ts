/**
 * Version stand-ins (iva7).
 *
 * When the only file found is another version than the playlist asks (a
 * remix for the original, the studio cut for a live one, an extended mix
 * for the radio edit), crate-sync places it anyway — and keeps looking for
 * the requested version with a version-strict search. When that arrives and
 * Lexicon has imported it, the Spotify→Lexicon match moves to it. Both
 * files stay in the library.
 *
 * Runs from wishlist-run (hourly). Every step is idempotent, so the first
 * run also back-fills downloads placed before this existed.
 */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { parseFile } from "music-metadata";
import * as schema from "../db/schema.js";
import type { getDb } from "../db/client.js";
import { parseVersion, versionFactor, type VersionKind } from "../matching/version.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("version-upgrade");

type Db = ReturnType<typeof getDb>;

/** versionFactor at or above this counts as the requested version ("Original Mix", generic "mix"). */
export const SAME_VERSION = 0.95;

export interface UpgradeConfig {
  /** Hours between version-strict searches. Default 168 (weekly). */
  intervalHours: number;
  /** Searches before giving up. Default 13 (~3 months weekly). */
  maxRetries: number;
}

export const DEFAULT_UPGRADE_CONFIG: UpgradeConfig = { intervalHours: 168, maxRetries: 13 };

export interface UpgradeDetail {
  expected: VersionKind;
  found: VersionKind;
  foundTitle: string;
  factor: number;
  /** Download row holding the requested version, once it arrived. */
  arrivedId?: string;
  /** Lexicon track the match moved to. */
  lexiconId?: string;
  isrc?: string;
}

/**
 * Title the placed file goes by: its tags, else the validation winner; ""
 * when validation kept neither. Never the placed filename — that is built
 * from the Spotify title, so it always "matches".
 */
export function foundTitle(dl: { verifyDetail: string | null }): string {
  try {
    const d = dl.verifyDetail ? JSON.parse(dl.verifyDetail) : {};
    if (d?.tags?.title) return String(d.tags.title);
    if (d?.winner?.title) return String(d.winner.title);
  } catch {
    /* no evidence */
  }
  return "";
}

/** Version kinds when `found` is another version than `expected`, else null. */
export function versionMismatch(
  expectedTitle: string,
  found: string,
): { expected: VersionKind; found: VersionKind; factor: number } | null {
  if (!found) return null;
  const e = parseVersion(expectedTitle);
  const f = parseVersion(found);
  const factor = versionFactor(e, f);
  return factor < SAME_VERSION ? { expected: e.kind, found: f.kind, factor } : null;
}

/** True when a search candidate names the requested version (used by the strict search). */
export function isRequestedVersion(expectedTitle: string, candidateTitle: string): boolean {
  return versionFactor(parseVersion(expectedTitle), parseVersion(candidateTitle)) >= SAME_VERSION;
}

/** ISRC codes embedded in a file's tags ([] when unreadable). */
export async function readFileIsrc(filePath: string): Promise<string[]> {
  try {
    const { common } = await parseFile(filePath, { skipCovers: true, duration: false });
    return (common.isrc ?? []).map((s) => s.replace(/[^A-Z0-9]/gi, "").toUpperCase());
  } catch {
    return [];
  }
}

interface Deps {
  now?: number;
  random?: () => number;
  readIsrc?: (filePath: string) => Promise<string[]>;
}

/**
 * Flag done downloads that are another version than their track asks. The
 * first search is spread over one interval so a back-fill doesn't burst.
 * Files whose embedded ISRC equals the track's are the same recording under
 * another name (Spotify drops "X Remix", DJ pools add "Clean Radio Edit") —
 * those are marked `skipped`.
 */
export async function markStandIns(db: Db, cfg: UpgradeConfig, deps: Deps = {}): Promise<number> {
  const now = deps.now ?? Date.now();
  const random = deps.random ?? Math.random;
  const readIsrc = deps.readIsrc ?? readFileIsrc;
  const intervalMs = cfg.intervalHours * 3600_000;

  const rows = db
    .select({
      id: schema.downloads.id,
      filePath: schema.downloads.filePath,
      verifyDetail: schema.downloads.verifyDetail,
      title: schema.tracks.title,
      isrc: schema.tracks.isrc,
    })
    .from(schema.downloads)
    .innerJoin(schema.tracks, eq(schema.tracks.id, schema.downloads.trackId))
    .where(and(eq(schema.downloads.status, "done"), sql`${schema.downloads.upgrade} IS NULL`))
    .all();

  let marked = 0;
  for (const r of rows) {
    const title = foundTitle(r);
    const mm = versionMismatch(r.title, title);
    if (!mm) continue;

    const detail: UpgradeDetail = { ...mm, foundTitle: title };
    const trackIsrc = r.isrc?.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    if (trackIsrc && r.filePath && (await readIsrc(r.filePath)).includes(trackIsrc)) {
      db.update(schema.downloads)
        .set({ upgrade: "skipped", upgradeDetail: JSON.stringify({ ...detail, isrc: trackIsrc }) })
        .where(eq(schema.downloads.id, r.id))
        .run();
      continue;
    }

    db.update(schema.downloads)
      .set({
        upgrade: "searching",
        upgradeRetries: 0,
        upgradeNextAt: now + Math.floor(random() * intervalMs),
        upgradeDetail: JSON.stringify(detail),
      })
      .where(eq(schema.downloads.id, r.id))
      .run();
    marked++;
  }
  if (marked > 0) log.info(`Flagged version stand-ins`, { marked });
  return marked;
}

/**
 * A stand-in whose track now has another done download in the requested
 * version (from the strict search, or already in another playlist) → `arrived`.
 */
export function detectArrivals(db: Db): number {
  const standIns = db
    .select()
    .from(schema.downloads)
    .where(eq(schema.downloads.upgrade, "searching"))
    .all();
  if (standIns.length === 0) return 0;

  const titles = new Map(
    db
      .select({ id: schema.tracks.id, title: schema.tracks.title })
      .from(schema.tracks)
      .where(inArray(schema.tracks.id, [...new Set(standIns.map((s) => s.trackId))]))
      .all()
      .map((t) => [t.id, t.title]),
  );

  let arrived = 0;
  for (const s of standIns) {
    const expected = titles.get(s.trackId);
    if (!expected) continue;
    const others = db
      .select()
      .from(schema.downloads)
      .where(
        and(
          eq(schema.downloads.trackId, s.trackId),
          eq(schema.downloads.status, "done"),
          ne(schema.downloads.id, s.id),
        ),
      )
      .all();
    // The requested version: another file, whose tags (not its Spotify-built name) say so.
    const right = others.find((o) => {
      if (!o.filePath || o.filePath === s.filePath) return false;
      if (o.upgrade != null && o.upgrade !== "skipped") return false;
      const title = foundTitle(o);
      return title !== "" && !versionMismatch(expected, title);
    });
    if (!right) continue;

    const detail: UpgradeDetail = { ...JSON.parse(s.upgradeDetail ?? "{}"), arrivedId: right.id };
    db.update(schema.downloads)
      .set({ upgrade: "arrived", upgradeDetail: JSON.stringify(detail) })
      .where(eq(schema.downloads.id, s.id))
      .run();
    arrived++;
  }
  if (arrived > 0) log.info(`Requested versions arrived`, { arrived });
  return arrived;
}

/**
 * Playlist folder + file name: survives Lexicon's "/Volumes/Macintosh HD"
 * prefix, and tells apart the same "Artist - Title" placed in two playlists.
 */
export function fileKey(p: string | null | undefined): string | undefined {
  const parts = p?.split("/").filter(Boolean) ?? [];
  return parts.length >= 2 ? parts.slice(-2).join("/").toLowerCase() : undefined;
}

/**
 * Once Lexicon has imported the arrived file, move the track's confirmed
 * Spotify→Lexicon match from the stand-in to it (the playlist follows the
 * match; the stand-in stays in the library). Only a confirmed match on the
 * stand-in moves: with none yet, wait for lexicon_match (never confirm past
 * Review); one on another track was set by hand — left alone.
 */
export function moveArrivedMatches(db: Db, lexiconTracks: { id: string; filePath: string }[]): number {
  const arrivedRows = db
    .select()
    .from(schema.downloads)
    .where(eq(schema.downloads.upgrade, "arrived"))
    .all();
  if (arrivedRows.length === 0) return 0;

  const lexByFile = new Map<string, string>();
  for (const t of lexiconTracks) {
    const k = fileKey(t.filePath);
    if (k) lexByFile.set(k, String(t.id));
  }

  let moved = 0;
  for (const s of arrivedRows) {
    const detail: UpgradeDetail = JSON.parse(s.upgradeDetail ?? "{}");
    const right = detail.arrivedId
      ? db.select().from(schema.downloads).where(eq(schema.downloads.id, detail.arrivedId)).get()
      : undefined;
    if (!right) {
      // The arrived row vanished (reconcile re-queued it) — back to searching.
      db.update(schema.downloads)
        .set({ upgrade: "searching", upgradeDetail: JSON.stringify({ ...detail, arrivedId: undefined }) })
        .where(eq(schema.downloads.id, s.id))
        .run();
      continue;
    }

    const newLexId = lexByFile.get(fileKey(right.filePath) ?? "");
    if (!newLexId) continue; // not imported yet

    const standInLexId = lexByFile.get(fileKey(s.filePath) ?? "");
    const confirmed = db
      .select()
      .from(schema.matches)
      .where(
        and(
          eq(schema.matches.sourceId, s.trackId),
          eq(schema.matches.targetType, "lexicon"),
          eq(schema.matches.status, "confirmed"),
        ),
      )
      .all();

    if (confirmed.length === 0) continue; // lexicon_match hasn't confirmed one yet

    const now = Date.now();
    const handSet = confirmed.some((m) => m.targetId !== newLexId && m.targetId !== standInLexId);
    if (handSet) {
      log.info(`Requested version imported, match left as set by hand`, { trackId: s.trackId });
    } else if (!confirmed.some((m) => m.targetId === newLexId)) {
      // Repoint (or create) the confirmed match; drop any other row for the new pair first (unique index).
      db.delete(schema.matches)
        .where(
          and(
            eq(schema.matches.sourceType, "spotify"),
            eq(schema.matches.sourceId, s.trackId),
            eq(schema.matches.targetType, "lexicon"),
            eq(schema.matches.targetId, newLexId),
          ),
        )
        .run();
      const fields = {
        targetId: newLexId,
        score: 1,
        confidence: "high" as const,
        method: "placed" as const,
        status: "confirmed" as const,
        updatedAt: now,
      };
      db.update(schema.matches).set(fields).where(eq(schema.matches.id, confirmed[0].id)).run();
      for (const extra of confirmed.slice(1)) {
        db.delete(schema.matches).where(eq(schema.matches.id, extra.id)).run();
      }
    }

    db.update(schema.downloads)
      .set({ upgrade: "replaced", upgradeDetail: JSON.stringify({ ...detail, lexiconId: newLexId }) })
      .where(eq(schema.downloads.id, s.id))
      .run();
    moved++;
  }
  if (moved > 0) log.info(`Moved playlist matches to the requested version`, { moved });
  return moved;
}

/**
 * True when stand-ins need a wishlist run on their own: a strict search is
 * due, or an arrival waits for Lexicon. The hourly scheduler otherwise only
 * fires on due wishlist rows, so an empty wishlist would stall upgrades.
 */
export function hasUpgradeWork(db: Db, now = Date.now()): boolean {
  const row = db
    .select({ id: schema.downloads.id })
    .from(schema.downloads)
    .where(
      sql`(${schema.downloads.upgrade} = 'searching' AND ${schema.downloads.upgradeNextAt} <= ${now})
        OR ${schema.downloads.upgrade} = 'arrived'`,
    )
    .limit(1)
    .get();
  return row !== undefined;
}

/** Queue version-strict searches for due stand-ins; give up after maxRetries. */
export function scheduleUpgradeSearches(
  db: Db,
  cfg: UpgradeConfig,
  now = Date.now(),
): { searches: number; gaveUp: number } {
  const due = db
    .select({ dl: schema.downloads, track: schema.tracks })
    .from(schema.downloads)
    .innerJoin(schema.tracks, eq(schema.tracks.id, schema.downloads.trackId))
    .where(and(eq(schema.downloads.upgrade, "searching"), sql`${schema.downloads.upgradeNextAt} <= ${now}`))
    .all();

  let searches = 0;
  let gaveUp = 0;
  for (const { dl, track } of due) {
    const retries = dl.upgradeRetries ?? 0;
    if (retries >= cfg.maxRetries) {
      db.update(schema.downloads).set({ upgrade: "gave_up" }).where(eq(schema.downloads.id, dl.id)).run();
      gaveUp++;
      continue;
    }

    const running = db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.type, "search"),
          sql`${schema.jobs.status} IN ('queued', 'running')`,
          sql`json_extract(${schema.jobs.payload}, '$.trackId') = ${dl.trackId}`,
        ),
      )
      .limit(1)
      .get();
    if (!running) {
      // Same insert as runner.createJob, on the db handed in.
      db.insert(schema.jobs).values({
        type: "search",
        status: "queued",
        priority: 1,
        payload: JSON.stringify({
          trackId: dl.trackId,
          playlistId: dl.playlistId,
          title: track.title,
          artist: track.artist,
          album: track.album,
          durationMs: track.durationMs,
          queryIndex: 0,
          upgradeOf: dl.id,
        }),
      }).run();
      searches++;
    }
    db.update(schema.downloads)
      .set({ upgradeRetries: retries + 1, upgradeNextAt: now + cfg.intervalHours * 3600_000 })
      .where(eq(schema.downloads.id, dl.id))
      .run();
  }
  if (searches > 0 || gaveUp > 0) log.info(`Version upgrade searches`, { searches, gaveUp });
  return { searches, gaveUp };
}
