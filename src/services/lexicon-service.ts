import type {
  LexiconTrack,
  LexiconPlaylist,
  LexiconPlaylistNode,
} from "../types/lexicon.js";
import type { LexiconConfig } from "../config.js";
import { withRetry } from "../utils/retry.js";

/** Normalize an ID (int or string) to string */
function normalizeId(id: unknown): string {
  return String(id);
}

/** Unwrap Lexicon API responses which may be wrapped in various ways */
function unwrapResponse<T>(body: unknown, key: string): T {
  let current = body;

  // Peel off up to 2 layers of wrapping (e.g. { data: { tracks: [...] } })
  for (let i = 0; i < 2; i++) {
    if (!current || typeof current !== "object" || Array.isArray(current)) break;
    const obj = current as Record<string, unknown>;

    if (key in obj) return obj[key] as T;
    if ("content" in obj && Array.isArray(obj.content)) return obj.content as T;
    if ("data" in obj) { current = obj.data; continue; }
    break;
  }

  return current as T;
}

function normalizeLexiconTrack(raw: Record<string, unknown>): LexiconTrack {
  // Duration: API returns seconds in `duration`, convert to ms
  let durationMs: number | undefined;
  if (raw.duration != null) {
    durationMs = Math.round(Number(raw.duration) * 1000);
  } else if (raw.durationMs != null) {
    durationMs = Number(raw.durationMs);
  } else if (raw.duration_ms != null) {
    durationMs = Number(raw.duration_ms);
  }

  return {
    id: normalizeId(raw.id),
    filePath: String(raw.location ?? raw.filePath ?? raw.file_path ?? ""),
    title: String(raw.title ?? ""),
    artist: String(raw.artist ?? ""),
    album: raw.albumTitle != null ? String(raw.albumTitle) : raw.album != null ? String(raw.album) : undefined,
    durationMs,
  };
}

function normalizeLexiconPlaylist(raw: Record<string, unknown>): LexiconPlaylist {
  const rawTrackIds = (raw.trackIds ?? raw.track_ids ?? []) as unknown[];
  const playlist: LexiconPlaylist = {
    id: normalizeId(raw.id),
    name: String(raw.name ?? ""),
    trackIds: Array.isArray(rawTrackIds) ? rawTrackIds.map(normalizeId) : [],
  };
  if (raw.type != null) playlist.type = String(raw.type);
  if (raw.parentId !== undefined) playlist.parentId = raw.parentId == null ? null : normalizeId(raw.parentId);
  return playlist;
}

/**
 * Lexicon answers an unknown playlist id with `400 {"message":"PlaylistNotExist","errorCode":101}`,
 * not 404 (bg93).
 */
function isPlaylistMissingError(err: unknown): boolean {
  return err instanceof Error && /\b404\b|PlaylistNotExist/.test(err.message);
}

export class LexiconService {
  private baseUrl: string;

  constructor(private config: LexiconConfig) {
    // Strip trailing slash and append /v1
    this.baseUrl = config.url.replace(/\/+$/, "") + "/v1";
  }

  private async request<T>(
    path: string,
    options: RequestInit = {},
  ): Promise<T> {
    return withRetry(async () => {
      const url = `${this.baseUrl}${path}`;
      const response = await fetch(url, {
        ...options,
        headers: {
          "Content-Type": "application/json",
          ...options.headers,
        },
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "<no body>");
        throw new Error(
          `Lexicon API error: ${response.status} ${response.statusText} — ${body}`,
        );
      }

      // Handle 204 No Content
      if (response.status === 204) {
        return undefined as T;
      }

      return response.json() as Promise<T>;
    });
  }

  /** Test connection to Lexicon */
  async ping(): Promise<boolean> {
    try {
      await this.request("/tracks?limit=1");
      return true;
    } catch {
      return false;
    }
  }

  /** Get all tracks from the Lexicon library (paginated, max 1000 per page) */
  async getTracks(): Promise<LexiconTrack[]> {
    const PAGE_SIZE = 1000;
    const allTracks: LexiconTrack[] = [];
    let offset = 0;

    while (true) {
      const raw = await this.request<unknown>(
        `/tracks?limit=${PAGE_SIZE}&offset=${offset}`,
      );
      const page = unwrapResponse<Record<string, unknown>[]>(raw, "tracks");
      allTracks.push(...page.map(normalizeLexiconTrack));

      if (page.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }

    return allTracks;
  }

  /** Search tracks by artist and/or title (client-side filtering since API has no search endpoint) */
  async searchTracks(query: {
    artist?: string;
    title?: string;
  }): Promise<LexiconTrack[]> {
    const all = await this.getTracks();
    return all.filter((t) => {
      if (query.artist && !t.artist.toLowerCase().includes(query.artist.toLowerCase())) {
        return false;
      }
      if (query.title && !t.title.toLowerCase().includes(query.title.toLowerCase())) {
        return false;
      }
      return true;
    });
  }

  /** Get a single track by ID */
  async getTrack(id: string): Promise<LexiconTrack | null> {
    try {
      const raw = await this.request<unknown>(`/track?id=${id}`);
      const track = unwrapResponse<Record<string, unknown>>(raw, "track");
      return normalizeLexiconTrack(track);
    } catch (err) {
      if (err instanceof Error && err.message.includes("404")) return null;
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Playlists
  // -------------------------------------------------------------------------

  /** Get all playlists (flattened from tree structure). */
  async getPlaylists(): Promise<LexiconPlaylist[]> {
    const raw = await this.request<unknown>("/playlists");
    const tree = unwrapResponse<Record<string, unknown>[]>(raw, "playlists");
    const results: LexiconPlaylist[] = [];
    const flatten = (nodes: Record<string, unknown>[]) => {
      for (const node of nodes) {
        results.push(normalizeLexiconPlaylist(node));
        if (Array.isArray(node.playlists)) {
          flatten(node.playlists as Record<string, unknown>[]);
        }
      }
    };
    flatten(tree);
    return results;
  }

  /**
   * Every node of the playlist tree (folders, playlists, smartlists),
   * flattened, each with the names of its ancestor folders. The synthetic
   * ROOT folder is left out of `path`.
   */
  async getPlaylistTree(): Promise<LexiconPlaylistNode[]> {
    const raw = await this.request<unknown>("/playlists");
    const tree = unwrapResponse<Record<string, unknown>[]>(raw, "playlists");
    const out: LexiconPlaylistNode[] = [];
    const walk = (nodes: Record<string, unknown>[], path: string[], parentId: string | null) => {
      for (const node of nodes) {
        const id = normalizeId(node.id);
        const name = String(node.name ?? "");
        const isRoot = parentId === null && name === "ROOT";
        if (!isRoot) {
          out.push({
            id,
            name,
            type: String(node.type ?? ""),
            parentId: node.parentId == null ? parentId : normalizeId(node.parentId),
            path,
          });
        }
        if (Array.isArray(node.playlists)) {
          walk(node.playlists as Record<string, unknown>[], isRoot ? path : [...path, name], id);
        }
      }
    };
    walk(tree, [], null);
    return out;
  }

  /**
   * Create a playlist. With `parentId` the playlist is moved into that folder
   * right after creation; if Lexicon refuses the move the playlist stays at
   * ROOT (still usable — callers link it by id) and `movedToParent` is false.
   */
  async createPlaylist(
    name: string,
    parentId?: string,
  ): Promise<LexiconPlaylist & { movedToParent?: boolean }> {
    const raw = await this.request<unknown>("/playlist", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    const playlist = normalizeLexiconPlaylist(unwrapResponse<Record<string, unknown>>(raw, "playlist"));
    if (parentId == null) return playlist;
    try {
      await this.request("/playlist", {
        method: "PATCH",
        body: JSON.stringify({ id: Number(playlist.id), parentId: Number(parentId) }),
      });
      return { ...playlist, parentId, movedToParent: true };
    } catch {
      return { ...playlist, movedToParent: false };
    }
  }

  /** Get a single playlist by id (with its trackIds). Null when it does not exist. */
  async getPlaylist(playlistId: string): Promise<LexiconPlaylist | null> {
    try {
      const raw = await this.request<unknown>(`/playlist?id=${playlistId}`);
      const playlist = unwrapResponse<Record<string, unknown>>(raw, "playlist");
      return normalizeLexiconPlaylist(playlist);
    } catch (err) {
      if (isPlaylistMissingError(err)) return null;
      throw err;
    }
  }

  /** Set the tracks for a playlist (ordered). Replaces existing tracks. */
  async setPlaylistTracks(playlistId: string, trackIds: string[]): Promise<void> {
    // Fetch current tracks to delete them first
    const raw = await this.request<unknown>(`/playlist?id=${playlistId}`);
    const current = unwrapResponse<Record<string, unknown>>(raw, "playlist");
    const existingPlaylist = normalizeLexiconPlaylist(current);

    // Delete existing tracks if any
    if (existingPlaylist.trackIds.length > 0) {
      await this.request("/playlist-tracks", {
        method: "DELETE",
        body: JSON.stringify({
          id: Number(playlistId),
          trackIds: existingPlaylist.trackIds.map(Number),
        }),
      });
    }

    // Add new tracks in order
    if (trackIds.length > 0) {
      await this.request("/playlist-tracks", {
        method: "PATCH",
        body: JSON.stringify({
          id: Number(playlistId),
          trackIds: trackIds.map(Number),
        }),
      });
    }
  }
}
