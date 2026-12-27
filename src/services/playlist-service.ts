import { eq, and, ne, sql, desc, inArray } from "drizzle-orm";
import {
  matches,
  downloads,
  jobs,
  syncLog,
  playlists as playlistsTable,
  playlistTracks as playlistTracksTable,
  type Playlist,
  type Track,
} from "../db/schema.js";
import type { SpotifyPlaylist, SpotifyTrack } from "../types/spotify.js";
import type {
  IPlaylistRepository,
  ITrackRepository,
  IPlaylistTrackRepository,
} from "../ports/repositories.js";
import { extractPlaylistId } from "../utils/spotify-url.js";
import { composeDescription, parseDescription } from "../utils/description.js";
import { isShutdownRequested } from "../utils/shutdown.js";
import { normalizeBase, normalizeArtist } from "../matching/normalize.js";
import { getDb } from "../db/client.js";
import {
  DrizzlePlaylistRepository,
  DrizzleTrackRepository,
  DrizzlePlaylistTrackRepository,
  DrizzleMatchRepository,
  DrizzleDownloadRepository,
} from "../db/repositories/index.js";

/** Most of the linked playlists a sync will treat as deleted on Spotify (ae52). */
export const MAX_DELETED_SHARE = 0.1;

/** What a sync did with playlists deleted on Spotify (ae52). */
export interface DeletedOnSpotify {
  /** Names of local copies deleted. */
  removed: string[];
  /** Names of local playlists that lost their Spotify link. */
  unlinked: string[];
  /** Missing playlists left alone because too many were missing. */
  removalRefused: number;
}

export type TrackStatus =
  | "in_lexicon"
  | "pending_review"
  | "downloading"
  | "downloaded"
  | "download_failed"
  | "search_failed"
  | "wishlisted"
  | "not_matched";

// ---------------------------------------------------------------------------
// Dependency injection
// ---------------------------------------------------------------------------

export interface PlaylistServiceDeps {
  playlists: IPlaylistRepository;
  tracks: ITrackRepository;
  playlistTracks: IPlaylistTrackRepository;
  /**
   * Raw DB handle — only used for cross-domain deriveTrackStatus queries
   * (matches, downloads, jobs) that don't warrant full repository abstraction
   * in PlaylistService. These are read-only status lookups.
   */
  db: ReturnType<typeof getDb>;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class PlaylistService {
  private playlists: IPlaylistRepository;
  private tracks: ITrackRepository;
  private playlistTracks: IPlaylistTrackRepository;
  private db: ReturnType<typeof getDb>;

  constructor(deps: PlaylistServiceDeps) {
    this.playlists = deps.playlists;
    this.tracks = deps.tracks;
    this.playlistTracks = deps.playlistTracks;
    this.db = deps.db;
  }

  /** Create a PlaylistService from a raw DB handle (convenience factory). */
  static fromDb(db: ReturnType<typeof getDb>): PlaylistService {
    return new PlaylistService({
      playlists: new DrizzlePlaylistRepository(db),
      tracks: new DrizzleTrackRepository(db),
      playlistTracks: new DrizzlePlaylistTrackRepository(db),
      db,
    });
  }

  /** Get all playlists, optionally filtered by name. */
  getPlaylists(options?: { filter?: string | RegExp }): Playlist[] {
    const all = this.playlists.findAll();
    if (!options?.filter) return all;

    const pattern = options.filter;
    if (pattern instanceof RegExp) {
      return all.filter((p) => pattern.test(p.name));
    }
    const q = pattern.toLowerCase();
    return all.filter((p) => p.name.toLowerCase().includes(q));
  }

  /** Get playlist by local DB id, spotify_id, or Spotify URL. */
  getPlaylist(id: string): Playlist | null {
    const normalizedId = extractPlaylistId(id);

    return (
      this.playlists.findById(normalizedId) ??
      this.playlists.findBySpotifyId(normalizedId) ??
      this.playlists.findByName(normalizedId) ??
      null
    );
  }

  /** Get tracks for a playlist, ordered by position. */
  getPlaylistTracks(
    playlistId: string,
    options?: { enriched?: boolean },
  ): Array<Track & { position: number; trackStatus?: TrackStatus }> {
    const rows = this.playlistTracks.findByPlaylistId(playlistId);

    if (!options?.enriched) return rows;

    return rows.map((row) => ({
      ...row,
      trackStatus: this.deriveTrackStatus(row.id),
    }));
  }

  /** Derive display status for a track from matches and downloads tables. */
  private deriveTrackStatus(trackId: string): TrackStatus {
    // Check for lexicon match (sourceType=spotify, sourceId=track.id, targetType=lexicon)
    const match = this.db
      .select({ status: matches.status })
      .from(matches)
      .where(
        and(
          eq(matches.sourceType, "spotify"),
          eq(matches.sourceId, trackId),
          eq(matches.targetType, "lexicon"),
        ),
      )
      .orderBy(desc(matches.updatedAt))
      .limit(1)
      .get();

    if (match) {
      if (match.status === "confirmed") return "in_lexicon";
      if (match.status === "pending") return "pending_review";
      // rejected matches fall through to check downloads
    }

    // Check for latest download
    const dl = this.db
      .select({ status: downloads.status })
      .from(downloads)
      .where(eq(downloads.trackId, trackId))
      .orderBy(desc(downloads.createdAt))
      .limit(1)
      .get();

    if (dl) {
      if (dl.status === "downloading" || dl.status === "searching" || dl.status === "validating" || dl.status === "moving") return "downloading";
      if (dl.status === "done") return "downloaded";
      if (dl.status === "wishlisted") return "wishlisted";
      if (dl.status === "failed") return "download_failed";
      if (dl.status === "pending") return "downloading";
    }

    // Check for failed search jobs (track went through pipeline but search found nothing)
    const searchJob = this.db
      .select({ status: jobs.status })
      .from(jobs)
      .where(
        and(
          eq(jobs.type, "search"),
          sql`json_extract(${jobs.payload}, '$.trackId') = ${trackId}`,
        ),
      )
      .orderBy(desc(jobs.createdAt))
      .limit(1)
      .get();

    if (searchJob?.status === "failed") return "search_failed";

    return "not_matched";
  }

  /** Upsert a playlist (insert or update by spotify_id). */
  upsertPlaylist(data: {
    spotifyId: string;
    name: string;
    description?: string;
    snapshotId?: string;
  }): Playlist {
    return this.playlists.upsert({ ...data, source: "spotify" });
  }

  /** Upsert a track (insert or update by spotify_id). */
  upsertTrack(data: {
    spotifyId: string;
    title: string;
    artist: string;
    album?: string;
    durationMs: number;
    isrc?: string;
    spotifyUri?: string;
  }): Track {
    return this.tracks.upsert(data);
  }

  /** Set tracks for a playlist (replaces all playlist_tracks entries). */
  setPlaylistTracks(
    playlistId: string,
    trackIds: string[],
    addedAt?: number,
  ): void {
    this.playlistTracks.setTracks(playlistId, trackIds, addedAt);
  }

  /** Store (or clear) the Lexicon playlist this playlist is pushed into (bg93). */
  setLexiconPlaylistId(playlistId: string, lexiconPlaylistId: string | null): void {
    this.playlists.updateFields(playlistId, { lexiconPlaylistId });
  }

  /** Lexicon playlist ids linked to any playlist other than `playlistId`. */
  lexiconIdsLinkedElsewhere(playlistId: string): Set<string> {
    return new Set(
      this.playlists
        .findAll()
        .filter((p) => p.id !== playlistId && p.lexiconPlaylistId)
        .map((p) => p.lexiconPlaylistId as string),
    );
  }

  /** Rename a playlist in the local DB. */
  renamePlaylist(playlistId: string, newName: string): void {
    this.playlists.updateFields(playlistId, { name: newName });
  }

  /** Bulk rename playlists matching a pattern. Optionally scoped to specific playlist IDs. */
  bulkRename(
    pattern: string | RegExp,
    replacement: string,
    options?: { dryRun?: boolean; playlistIds?: string[] },
  ): Array<{ id: string; oldName: string; newName: string }> {
    const regex = typeof pattern === "string" ? new RegExp(pattern) : pattern;
    let candidates = this.getPlaylists();

    if (options?.playlistIds && options.playlistIds.length > 0) {
      const idSet = new Set(options.playlistIds);
      candidates = candidates.filter((p) => idSet.has(p.id));
    }

    const results: Array<{ id: string; oldName: string; newName: string }> = [];

    for (const pl of candidates) {
      const newName = pl.name.replace(regex, replacement);
      if (newName !== pl.name) {
        results.push({ id: pl.id, oldName: pl.name, newName });
      }
    }

    if (!options?.dryRun) {
      for (const r of results) {
        this.renamePlaylist(r.id, r.newName);
      }
    }

    return results;
  }

  /** Update local playlist metadata (tags, notes, pinned). Partial update. */
  updateMetadata(
    playlistId: string,
    data: { tags?: string; notes?: string; pinned?: number },
  ): void {
    this.playlists.updateFields(playlistId, data);
  }

  /** Compose a Spotify description string from playlist tags + notes. */
  composeDescription(playlistId: string): string {
    const playlist = this.getPlaylist(playlistId);
    if (!playlist) {
      throw new Error(`Playlist not found: ${playlistId}`);
    }
    return composeDescription(playlist.notes ?? null, playlist.tags ?? null);
  }

  /**
   * Remove a playlist, its playlist_tracks entries and its pending
   * search/download jobs, all or nothing. Downloads and sync_log rows that
   * point at it are detached or dropped first (iis4), see deletePlaylistRows.
   */
  removePlaylist(playlistId: string): void {
    this.db.transaction(() => this.deletePlaylistRows(playlistId));
  }

  /**
   * Delete a playlist with its junction rows and pending jobs. Callers wrap it
   * in a transaction. Queued/failed search and download jobs for a playlist
   * that no longer exists fetched the file and then failed on the downloads
   * foreign key, re-queued every hour (v5af). A running job is left to the
   * handlers' own check.
   *
   * Downloads and sync_log rows reference playlists.id without ON DELETE, so
   * the playlist delete failed while any pointed at it (iis4):
   * - Not-yet-acquired downloads (pending, failed, wishlisted) move, with
   *   their queued/failed jobs, to a playlist that still wants the track: the
   *   merge target, or else another playlist that has it (ae52). Not when
   *   that playlist already has a downloads row for the track, or no playlist
   *   wants it: then they are deleted. Detaching them instead would keep them
   *   retrying: the wishlist retries playlist-less rows (liked songs).
   * - Done and in-flight downloads keep their history with playlist_id NULL.
   * - sync_log rows keep their history with playlist_id NULL.
   */
  private deletePlaylistRows(playlistId: string, mergeTargetId?: string): void {
    const notAcquired = ["pending", "failed", "wishlisted"] as const;
    const ofPlaylist = eq(downloads.playlistId, playlistId);
    const pendingJobsOf = (trackId?: string) =>
      sql`${jobs.type} IN ('search', 'download') AND ${jobs.status} IN ('queued', 'failed')
        AND json_extract(${jobs.payload}, '$.playlistId') = ${playlistId}
        ${trackId === undefined ? sql`` : sql`AND json_extract(${jobs.payload}, '$.trackId') = ${trackId}`}`;

    const unacquired = this.db
      .select({ id: downloads.id, trackId: downloads.trackId })
      .from(downloads)
      .where(and(ofPlaylist, inArray(downloads.status, [...notAcquired])))
      .all();
    for (const row of unacquired) {
      const heir = this.downloadHeir(row.trackId, playlistId, mergeTargetId);
      if (!heir) continue;
      this.db.update(downloads).set({ playlistId: heir }).where(eq(downloads.id, row.id)).run();
      this.db
        .update(jobs)
        .set({ payload: sql`json_set(${jobs.payload}, '$.playlistId', ${heir})` })
        .where(pendingJobsOf(row.trackId))
        .run();
    }

    this.db.delete(jobs).where(pendingJobsOf()).run();
    this.db
      .delete(downloads)
      .where(and(ofPlaylist, inArray(downloads.status, [...notAcquired])))
      .run();
    this.db.update(downloads).set({ playlistId: null }).where(ofPlaylist).run();
    this.db.update(syncLog).set({ playlistId: null }).where(eq(syncLog.playlistId, playlistId)).run();

    this.playlistTracks.removeByPlaylistId(playlistId);
    this.playlists.remove(playlistId);
  }

  /**
   * The playlist a deleted playlist's unacquired download of `trackId` moves
   * to: the merge target, or else the first other playlist (by name) that has
   * the track. None when that playlist (any of them, without a merge target)
   * already has a downloads row for the track.
   */
  private downloadHeir(trackId: string, playlistId: string, mergeTargetId?: string): string | undefined {
    const candidates = mergeTargetId
      ? [mergeTargetId]
      : this.db
          .selectDistinct({ id: playlistsTable.id, name: playlistsTable.name })
          .from(playlistTracksTable)
          .innerJoin(playlistsTable, eq(playlistsTable.id, playlistTracksTable.playlistId))
          .where(and(eq(playlistTracksTable.trackId, trackId), ne(playlistTracksTable.playlistId, playlistId)))
          .orderBy(playlistsTable.name, playlistsTable.id)
          .all()
          .map((p) => p.id);
    if (candidates.length === 0) return undefined;
    const covered = this.db
      .select({ id: downloads.id })
      .from(downloads)
      .where(and(eq(downloads.trackId, trackId), inArray(downloads.playlistId, candidates)))
      .limit(1)
      .get();
    return covered ? undefined : candidates[0];
  }

  /**
   * Import tracks into a new playlist. Deduplicates by title+artist.
   * If a matching track already exists in the DB, reuses it.
   */
  importTracks(
    playlistName: string,
    tracks: Array<{ title: string; artist: string; album?: string; durationMs?: number; isrc?: string }>,
  ): { playlistId: string; added: number; duplicates: number } {
    const playlist = this.createLocalPlaylist(playlistName, "file");
    const trackIds: string[] = [];
    const seen = new Set<string>();
    let duplicates = 0;

    for (const t of tracks) {
      const key = `${t.artist.toLowerCase()}::${t.title.toLowerCase()}`;
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      seen.add(key);

      // Reuse existing track if it matches by title+artist
      const existing = this.tracks.findByTitleArtist(t.title, t.artist);
      if (existing) {
        trackIds.push(existing.id);
      } else {
        const inserted = this.tracks.insert({
          title: t.title,
          artist: t.artist,
          album: t.album,
          durationMs: t.durationMs,
          isrc: t.isrc,
        });
        trackIds.push(inserted.id);
      }
    }

    this.setPlaylistTracks(playlist.id, trackIds);
    return { playlistId: playlist.id, added: trackIds.length, duplicates };
  }

  /**
   * Find duplicate tracks within a playlist.
   * A track is a duplicate if it matches an earlier track by:
   * 1. Same spotifyUri (exact duplicate)
   * 2. Same ISRC (same recording, different releases)
   * 3. Same normalized title + artist
   *
   * Returns groups of duplicates. The first track in each group is the one to keep.
   */
  findDuplicates(
    playlistId: string,
  ): Array<{ kept: Track & { position: number }; duplicates: Array<Track & { position: number }>; reason: string }> {
    const tracks = this.getPlaylistTracks(playlistId);
    const groups: Array<{ kept: Track & { position: number }; duplicates: Array<Track & { position: number }>; reason: string }> = [];

    // Track which canonical entry each track maps to, keyed by match criterion
    const seenUri = new Map<string, number>(); // spotifyUri → index in tracks
    const seenIsrc = new Map<string, number>(); // isrc → index
    const seenNorm = new Map<string, number>(); // normalizedKey → index

    // Map from "kept" track index → group entry
    const groupMap = new Map<number, (typeof groups)[number]>();

    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      let matchIdx: number | undefined;
      let reason = "";

      // 1. Exact URI match
      if (t.spotifyUri) {
        const prev = seenUri.get(t.spotifyUri);
        if (prev !== undefined) {
          matchIdx = prev;
          reason = "same URI";
        } else {
          seenUri.set(t.spotifyUri, i);
        }
      }

      // 2. ISRC match
      if (matchIdx === undefined && t.isrc) {
        const prev = seenIsrc.get(t.isrc);
        if (prev !== undefined) {
          matchIdx = prev;
          reason = "same ISRC";
        } else {
          seenIsrc.set(t.isrc, i);
        }
      }

      // 3. Normalized title + artist
      if (matchIdx === undefined) {
        const key = `${normalizeArtist(t.artist)}::${normalizeBase(t.title)}`;
        const prev = seenNorm.get(key);
        if (prev !== undefined) {
          matchIdx = prev;
          reason = "same title + artist";
        } else {
          seenNorm.set(key, i);
        }
      }

      if (matchIdx !== undefined) {
        const existing = groupMap.get(matchIdx);
        if (existing) {
          existing.duplicates.push(t);
        } else {
          const group = { kept: tracks[matchIdx], duplicates: [t], reason };
          groups.push(group);
          groupMap.set(matchIdx, group);
        }
      }
    }

    return groups;
  }

  /**
   * Remove duplicate tracks from a playlist.
   * Keeps the first occurrence, removes subsequent duplicates.
   */
  removeDuplicates(
    playlistId: string,
    opts?: { dryRun?: boolean },
  ): { groups: ReturnType<PlaylistService["findDuplicates"]>; removed: number } {
    const groups = this.findDuplicates(playlistId);
    const removed = groups.reduce((sum, g) => sum + g.duplicates.length, 0);

    if (opts?.dryRun || removed === 0) {
      return { groups, removed };
    }

    // Build set of track IDs to remove (by position, since same track could appear multiple times)
    const removePositions = new Set<number>();
    for (const g of groups) {
      for (const dup of g.duplicates) {
        removePositions.add(dup.position);
      }
    }

    // Rebuild playlist without duplicate positions
    const tracks = this.getPlaylistTracks(playlistId);
    const keepTrackIds = tracks
      .filter((t) => !removePositions.has(t.position))
      .map((t) => t.id);

    this.setPlaylistTracks(playlistId, keepTrackIds);

    return { groups, removed };
  }

  /**
   * Merge tracks from source playlists into a target playlist (union — no duplicates).
   * Preserves target's existing track order and appends new tracks at the end.
   *
   * @throws Error if a source ID is the same as the target ID
   */
  mergePlaylists(
    targetId: string,
    sourceIds: string[],
    opts?: { deleteSources?: boolean; dryRun?: boolean },
  ): { added: number; duplicates: number; sourcesDeleted: number } {
    if (opts?.dryRun) return this.applyMerge(targetId, sourceIds, opts);
    return this.db.transaction(() => this.applyMerge(targetId, sourceIds, opts));
  }

  /**
   * Merge sources into a new local playlist. The playlist is created in the
   * same transaction as the merge, so a failed merge leaves no empty
   * playlist behind (iis4).
   */
  mergeIntoNewPlaylist(
    name: string,
    sourceIds: string[],
    opts?: { deleteSources?: boolean },
  ): { targetId: string; added: number; duplicates: number; sourcesDeleted: number } {
    return this.db.transaction(() => {
      const target = this.createLocalPlaylist(name);
      return { targetId: target.id, ...this.applyMerge(target.id, sourceIds, opts) };
    });
  }

  /** Merge body; callers provide the transaction (none needed for a dry run). */
  private applyMerge(
    targetId: string,
    sourceIds: string[],
    opts?: { deleteSources?: boolean; dryRun?: boolean },
  ): { added: number; duplicates: number; sourcesDeleted: number } {
    // Validate: source cannot be the same as target
    for (const sourceId of sourceIds) {
      if (sourceId === targetId) {
        throw new Error("Cannot merge a playlist into itself");
      }
    }

    // Get target playlist's existing track IDs (ordered)
    const targetTracks = this.playlistTracks.findTrackIdsByPlaylistId(targetId);
    const existingTrackIds = new Set(targetTracks.map((t) => t.trackId));
    const mergedTrackIds = targetTracks.map((t) => t.trackId);

    let added = 0;
    let duplicates = 0;

    // For each source playlist, get its tracks in order
    for (const sourceId of sourceIds) {
      const sourceTracks = this.playlistTracks.findTrackIdsByPlaylistId(sourceId);
      for (const st of sourceTracks) {
        if (existingTrackIds.has(st.trackId)) {
          duplicates++;
        } else {
          existingTrackIds.add(st.trackId);
          mergedTrackIds.push(st.trackId);
          added++;
        }
      }
    }

    // In dry-run mode, return counts without modifying anything
    if (opts?.dryRun) {
      return { added, duplicates, sourcesDeleted: opts.deleteSources ? sourceIds.length : 0 };
    }

    // Runs inside the caller's transaction, so a failed source delete leaves
    // nothing half-merged
    let sourcesDeleted = 0;
    this.playlistTracks.setTracks(targetId, mergedTrackIds);

    if (opts?.deleteSources) {
      for (const sourceId of sourceIds) {
        this.deletePlaylistRows(sourceId, targetId);
        sourcesDeleted++;
      }
    }

    return { added, duplicates, sourcesDeleted };
  }

  /** Create a new local-only playlist (no Spotify ID). */
  createLocalPlaylist(name: string, source: string = "local"): Playlist {
    return this.db
      .insert(playlistsTable)
      .values({ name, source })
      .returning()
      .get();
  }

  /**
   * Get tracks that differ between local DB and Spotify.
   * Compares local playlist tracks (by spotifyUri) against Spotify's current state.
   */
  getPlaylistDiff(
    playlistId: string,
    spotifyTracks: SpotifyTrack[],
  ): {
    toAdd: string[];
    toRemove: string[];
    renamed: boolean;
  } {
    const playlist = this.getPlaylist(playlistId);
    if (!playlist) {
      throw new Error(`Playlist not found: ${playlistId}`);
    }

    const localTracks = this.getPlaylistTracks(playlistId);

    // Build sets of Spotify URIs — exclude local/broken URIs entirely
    const localUris = new Set(
      localTracks
        .map((t) => t.spotifyUri)
        .filter((uri): uri is string => uri != null && !uri.startsWith("spotify:local:")),
    );
    const spotifyUris = new Set(spotifyTracks.map((t) => t.uri));

    // URIs in local but not in Spotify → need to add
    const toAdd = [...localUris].filter((uri) => !spotifyUris.has(uri));

    // URIs in Spotify but not in local → need to remove
    // Only remove if we have real local tracks to compare against
    const toRemove = localUris.size > 0
      ? [...spotifyUris].filter((uri) => !localUris.has(uri))
      : []; // Don't remove anything if local only has broken tracks

    const renamed = false;

    return { toAdd, toRemove, renamed };
  }

  /** Update the snapshot_id for a playlist. */
  updateSnapshotId(playlistId: string, snapshotId: string): void {
    this.playlists.updateFields(playlistId, { snapshotId });
  }

  /** Link a local-only playlist to a newly created Spotify playlist. */
  linkToSpotify(playlistId: string, spotifyId: string, snapshotId?: string): void {
    this.playlists.updateFields(playlistId, { spotifyId, snapshotId: snapshotId ?? null });
  }

  /**
   * Point a playlist at another Spotify playlist. spotify_id is unique: when a
   * sync already imported that Spotify playlist as its own row, the row is
   * folded into this one first, its pending downloads included.
   */
  relinkToSpotify(playlistId: string, spotifyId: string): void {
    this.db.transaction(() => {
      const imported = this.playlists.findBySpotifyId(spotifyId);
      if (imported && imported.id !== playlistId) this.deletePlaylistRows(imported.id, playlistId);
      this.linkToSpotify(playlistId, spotifyId);
    });
  }

  /**
   * Attach a Spotify search match to a local track. spotify_id is unique —
   * if another row already owns it (the same song already exists in the DB
   * from a different playlist), repoint this playlist's junction entry at
   * that existing row instead of updating in place, mirroring the
   * dedupe-by-reuse pattern in importTracks().
   */
  attachSpotifyMatch(
    playlistId: string,
    localTrackId: string,
    position: number,
    spotifyTrack: SpotifyTrack,
  ): void {
    const existing = this.tracks.findBySpotifyId(spotifyTrack.id);
    if (existing && existing.id !== localTrackId) {
      this.playlistTracks.removeTrack(playlistId, localTrackId);
      this.playlistTracks.upsertJunction(playlistId, existing.id, position);
      return;
    }
    this.tracks.updateFields(localTrackId, {
      spotifyId: spotifyTrack.id,
      spotifyUri: spotifyTrack.uri,
      isLocal: 0,
    });
  }

  // ---------------------------------------------------------------------------
  // API → DB sync (moved from SpotifyService)
  // ---------------------------------------------------------------------------

  /**
   * Sync playlists from the Spotify API into the local DB.
   * Upserts each playlist by spotify_id, then handles playlists deleted on
   * Spotify, see removeDeletedOnSpotify.
   */
  syncPlaylistsFromApi(
    apiPlaylists: SpotifyPlaylist[],
    currentUserId: string,
  ): { added: number; updated: number; unchanged: number } & DeletedOnSpotify {
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let interrupted = false;

    for (const pl of apiPlaylists) {
      if (isShutdownRequested()) {
        interrupted = true;
        break;
      }

      const isOwned = pl.ownerId === currentUserId ? 1 : 0;
      const existing = this.playlists.findBySpotifyId(pl.id);

      if (!existing) {
        const parsed = parseDescription(pl.description);
        this.playlists.upsert({
          spotifyId: pl.id,
          name: pl.name,
          description: pl.description ?? null,
          snapshotId: pl.snapshotId,
          isOwned,
          ownerId: pl.ownerId,
          ownerName: pl.ownerName,
          notes: parsed.notes || null,
          tags: parsed.tags.length > 0 ? JSON.stringify(parsed.tags) : null,
        });
        // Update lastSynced separately since upsert doesn't handle it
        const inserted = this.playlists.findBySpotifyId(pl.id);
        if (inserted) this.playlists.updateFields(inserted.id, { lastSynced: Date.now() });
        added++;
      } else if (
        existing.snapshotId !== pl.snapshotId ||
        existing.name !== pl.name ||
        existing.isOwned !== isOwned
      ) {
        this.playlists.updateFields(existing.id, {
          name: pl.name,
          description: pl.description ?? null,
          snapshotId: pl.snapshotId,
          isOwned,
          ownerId: pl.ownerId,
          ownerName: pl.ownerName,
          lastSynced: Date.now(),
        });
        updated++;
      } else {
        unchanged++;
      }
    }

    const deleted = interrupted
      ? { removed: [], unlinked: [], removalRefused: 0 }
      : this.removeDeletedOnSpotify(apiPlaylists);
    return { added, updated, unchanged, ...deleted };
  }

  /**
   * Playlists deleted on Spotify (ae52): a linked playlist missing from the
   * user's full Spotify playlist list. A Spotify playlist's local copy is
   * deleted like a UI delete (removePlaylist); a local playlist that was
   * pushed to Spotify only loses its Spotify link. Refused, changing nothing,
   * when more than MAX_DELETED_SHARE of the linked playlists are missing:
   * that looks like a bad API response, not deletions.
   */
  private removeDeletedOnSpotify(apiPlaylists: SpotifyPlaylist[]): DeletedOnSpotify {
    const onSpotify = new Set(apiPlaylists.map((p) => p.id));
    const linked = this.playlists.findAll().filter((p) => p.spotifyId);
    const missing = linked.filter((p) => !onSpotify.has(p.spotifyId as string));
    if (missing.length === 0) return { removed: [], unlinked: [], removalRefused: 0 };
    if (missing.length > linked.length * MAX_DELETED_SHARE) {
      return { removed: [], unlinked: [], removalRefused: missing.length };
    }

    const removed: string[] = [];
    const unlinked: string[] = [];
    for (const p of missing) {
      if (p.source === "local") {
        this.playlists.updateFields(p.id, { spotifyId: null, snapshotId: null });
        unlinked.push(p.name);
      } else {
        this.removePlaylist(p.id);
        removed.push(p.name);
      }
    }
    return { removed, unlinked, removalRefused: 0 };
  }

  /**
   * Record or clear a playlist's sync-failure state (bg69) — callers wrap
   * their own sync attempt (Spotify API fetch + `syncPlaylistTracksFromApi`)
   * and call this on catch (failure) or after success (clear), so a stale
   * `lastSynced` can be told apart from "sync is silently broken here."
   * Pass `null` to clear.
   */
  recordSyncResult(playlistId: string, error: string | null): void {
    this.playlists.updateFields(playlistId, {
      lastSyncError: error,
      lastSyncErrorAt: error ? Date.now() : null,
    });
  }

  /**
   * Sync a single playlist's tracks from Spotify API data into the local DB.
   * Upserts each track by spotify_id, then syncs the playlist_tracks junction.
   */
  syncPlaylistTracksFromApi(
    spotifyPlaylistId: string,
    apiTracks: SpotifyTrack[],
  ): { added: number; updated: number } {
    const playlist = this.playlists.findBySpotifyId(spotifyPlaylistId);

    if (!playlist) {
      throw new Error(
        `Playlist with spotify_id "${spotifyPlaylistId}" not found in DB. Run syncPlaylistsFromApi() first.`,
      );
    }

    let added = 0;
    let updated = 0;
    const syncedTrackIds = new Set<string>();
    // A song listed twice has one row: keep its earliest date
    const earliest = new Map<string, number>();

    for (let position = 0; position < apiTracks.length; position++) {
      const t = apiTracks[position];

      const existingTrack = this.tracks.findBySpotifyId(t.id);
      let trackId: string;

      const isLocal = t.isLocal || t.uri.startsWith("spotify:local:") ? 1 : 0;

      if (!existingTrack) {
        const inserted = this.tracks.upsert({
          spotifyId: t.id,
          title: t.title,
          artist: t.artist,
          album: t.album,
          durationMs: t.durationMs,
          isrc: t.isrc ?? null,
          spotifyUri: t.uri,
          isLocal,
        });
        trackId = inserted.id;
        added++;
      } else {
        if (
          existingTrack.title !== t.title ||
          existingTrack.artist !== t.artist ||
          existingTrack.album !== t.album ||
          existingTrack.isLocal !== isLocal
        ) {
          this.tracks.upsert({
            spotifyId: t.id,
            title: t.title,
            artist: t.artist,
            album: t.album,
            durationMs: t.durationMs,
            isrc: t.isrc ?? null,
            spotifyUri: t.uri,
            isLocal,
          });
          updated++;
        }
        trackId = existingTrack.id;
      }

      if (t.addedAt != null) {
        earliest.set(trackId, Math.min(t.addedAt, earliest.get(trackId) ?? Infinity));
      }
      this.playlistTracks.upsertJunction(playlist.id, trackId, position, earliest.get(trackId) ?? t.addedAt);
      syncedTrackIds.add(trackId);
    }

    // Remove tracks no longer in the playlist (use IDs we actually synced, not re-lookup)
    this.playlistTracks.removeStale(playlist.id, syncedTrackIds);

    // Count broken tracks: local tracks in the data + unavailable tracks (null from API)
    const localCount = apiTracks.filter(t => t.isLocal || t.uri.startsWith("spotify:local:")).length;
    const unavailableCount = (apiTracks as SpotifyTrack[] & { unavailableCount?: number }).unavailableCount ?? 0;
    const brokenCount = localCount + unavailableCount;
    this.playlists.updateFields(playlist.id, { lastSynced: Date.now(), brokenTracks: brokenCount });

    return { added, updated };
  }
}
