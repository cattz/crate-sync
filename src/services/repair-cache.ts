import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SpotifyTrack } from "../types/spotify.js";

export const REPAIR_CACHE_PATH = "./data/repair-search-cache.json";

/**
 * Spotify search results by query, kept between runs. The same songs sit in
 * many playlists, and creating a repaired playlist re-plans what was previewed.
 * Holds raw results, not verdicts, so matching rules can change without
 * searching again.
 */
export interface RepairCache {
  get(query: string): SpotifyTrack[] | undefined;
  set(query: string, results: SpotifyTrack[]): void;
  save(): void;
}

export function memoryRepairCache(): RepairCache {
  const map = new Map<string, SpotifyTrack[]>();
  return { get: (q) => map.get(q), set: (q, r) => void map.set(q, r), save: () => {} };
}

export function fileRepairCache(path: string = REPAIR_CACHE_PATH): RepairCache {
  const read = (): Record<string, SpotifyTrack[]> => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as Record<string, SpotifyTrack[]>;
    } catch {
      return {}; // missing or unreadable: it only costs searches
    }
  };
  const map = new Map(Object.entries(read()));
  const fresh = new Map<string, SpotifyTrack[]>();
  return {
    get: (q) => map.get(q),
    set: (q, r) => {
      map.set(q, r);
      fresh.set(q, r);
    },
    save: () => {
      if (fresh.size === 0) return;
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      // Re-read so the CLI and the server don't drop each other's results
      writeFileSync(tmp, JSON.stringify({ ...read(), ...Object.fromEntries(fresh) }));
      renameSync(tmp, path);
      fresh.clear();
    },
  };
}
