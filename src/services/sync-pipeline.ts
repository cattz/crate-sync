import type { Config } from "../config.js";
import type { TrackInfo } from "../types/common.js";
import type { NewMatch } from "../db/schema.js";
import type {
  IPlaylistRepository,
  ITrackRepository,
  IPlaylistTrackRepository,
  IMatchRepository,
  IDownloadRepository,
} from "../ports/repositories.js";
import { getDb } from "../db/client.js";
import {
  DrizzlePlaylistRepository,
  DrizzleTrackRepository,
  DrizzlePlaylistTrackRepository,
  DrizzleMatchRepository,
  DrizzleDownloadRepository,
} from "../db/repositories/index.js";
import { createMatcher } from "../matching/index.js";
import { buildArtistTokenIndex, prefilterByArtistTokens } from "../matching/artist-index.js";
import { LexiconService } from "./lexicon-service.js";
import { createLogger } from "../utils/logger.js";
import { emitJobEvent } from "../jobs/runner.js";

const log = createLogger("sync-pipeline");

// ---------------------------------------------------------------------------
// Dependency injection types
// ---------------------------------------------------------------------------

export interface SyncPipelineDeps {
  playlists: IPlaylistRepository;
  tracks: ITrackRepository;
  playlistTracks: IPlaylistTrackRepository;
  matches: IMatchRepository;
  downloads: IDownloadRepository;
  lexiconService?: LexiconService;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MatchedTrack {
  dbTrackId: string;
  track: TrackInfo;
  lexiconTrackId?: string;
  /** The Lexicon candidate's details (for review UI comparison). */
  lexiconTrack?: TrackInfo;
  score: number;
  confidence: "high" | "review" | "low";
  method: string;
}

export interface MatchPlaylistResult {
  playlistName: string;
  confirmed: MatchedTrack[];
  pending: MatchedTrack[];
  notFound: Array<{ dbTrackId: string; track: TrackInfo }>;
  total: number;
  tagged: number;
}

export interface MatchTrackResult {
  status: "confirmed" | "pending" | "not_found";
  match?: { lexiconTrackId: string; score: number; confidence: string; method: string };
  tagged: boolean;
}

export interface TagResult {
  tagged: number;
  skipped: number;
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

export class SyncPipeline {
  private deps: SyncPipelineDeps;

  constructor(
    private config: Config,
    deps: SyncPipelineDeps,
  ) {
    this.deps = deps;
  }

  /** Create a SyncPipeline from config with Drizzle-backed repositories. */
  static fromConfig(config: Config, overrides?: Partial<SyncPipelineDeps>): SyncPipeline {
    const db = getDb();
    return new SyncPipeline(config, {
      playlists: overrides?.playlists ?? new DrizzlePlaylistRepository(db),
      tracks: overrides?.tracks ?? new DrizzleTrackRepository(db),
      playlistTracks: overrides?.playlistTracks ?? new DrizzlePlaylistTrackRepository(db),
      matches: overrides?.matches ?? new DrizzleMatchRepository(db),
      downloads: overrides?.downloads ?? new DrizzleDownloadRepository(db),
      lexiconService: overrides?.lexiconService,
    });
  }

  private getLexiconService() {
    return this.deps.lexiconService ?? new LexiconService(this.config.lexicon);
  }

  // -------------------------------------------------------------------------
  // matchTrack — match a single track against Lexicon
  // -------------------------------------------------------------------------

  async matchTrack(trackId: string): Promise<MatchTrackResult> {
    // 1. Fetch track
    const row = this.deps.tracks.findById(trackId);

    if (!row) {
      throw new Error(`Track not found: ${trackId}`);
    }

    const trackInfo: TrackInfo = {
      title: row.title,
      artist: row.artist,
      album: row.album ?? undefined,
      durationMs: row.durationMs,
      isrc: row.isrc ?? undefined,
      uri: row.spotifyUri ?? undefined,
    };

    // 2. Find playlists this track belongs to (for tags)
    const playlistRows = this.deps.playlistTracks.findPlaylistsForTrack(trackId);

    // 3. Check for existing matches
    const existingMatches = this.deps.matches.findBySourceIdAndTargetType(
      "spotify",
      trackId,
      "lexicon",
    );

    const rejectedPairs = new Set<string>();
    let existingConfirmed: (typeof existingMatches)[0] | undefined;

    for (const m of existingMatches) {
      if (m.status === "confirmed") {
        if (!existingConfirmed || m.updatedAt > existingConfirmed.updatedAt) {
          existingConfirmed = m;
        }
      } else if (m.status === "rejected") {
        rejectedPairs.add(`${m.sourceId}:${m.targetId}`);
      }
    }

    // If already confirmed, tag and return
    if (existingConfirmed) {
      let tagged = false;
      if (existingConfirmed.targetId) {
        tagged = await this.tagTrackFromPlaylists(
          existingConfirmed.targetId,
          playlistRows,
        );
      }
      return {
        status: "confirmed",
        match: {
          lexiconTrackId: existingConfirmed.targetId,
          score: existingConfirmed.score,
          confidence: existingConfirmed.confidence,
          method: existingConfirmed.method,
        },
        tagged,
      };
    }

    // 4. Get Lexicon tracks and run matcher
    const lexicon = this.getLexiconService();
    const lexiconTracks = await lexicon.getTracks();

    const lexiconCandidates: TrackInfo[] = lexiconTracks.map((lt) => ({
      title: lt.title,
      artist: lt.artist,
      album: lt.album ?? undefined,
      durationMs: lt.durationMs ?? undefined,
    }));

    const matcher = createMatcher(
      this.config.matching,
      "lexicon",
      this.config.matching.lexiconWeights,
      this.config.matching.artistRejectThreshold,
    );
    const results = matcher.match(trackInfo, lexiconCandidates);

    // Find best non-rejected match
    let best: (typeof results)[0] | undefined;
    let lexiconTrackId: string | undefined;

    for (const candidate of results) {
      const lexIdx = lexiconCandidates.indexOf(candidate.candidate);
      const candidateId = lexIdx >= 0 ? lexiconTracks[lexIdx].id : undefined;

      if (candidateId && rejectedPairs.has(`${trackId}:${candidateId}`)) {
        continue;
      }

      best = candidate;
      lexiconTrackId = candidateId;
      break;
    }

    // Near-miss parking (bg45): low-confidence matches at/above the
    // near-miss floor park as pending instead of falling to not_found
    const nearMissThreshold = Math.min(
      this.config.matching.nearMissThreshold ?? 0.5,
      this.config.matching.notFoundThreshold ?? 0.65,
    );
    if (!best || !lexiconTrackId || best.score < nearMissThreshold) {
      return { status: "not_found", tagged: false };
    }

    // 5. Persist match
    const status =
      best.confidence === "high"
        ? ("confirmed" as const)
        : ("pending" as const);

    const lexiconById = new Map<string, TrackInfo>();
    for (let i = 0; i < lexiconTracks.length; i++) {
      lexiconById.set(lexiconTracks[i].id, lexiconCandidates[i]);
    }

    const targetMeta = lexiconTrackId
      ? JSON.stringify(lexiconById.get(lexiconTrackId))
      : undefined;

    this.deps.matches.upsertWithConflict({
      sourceType: "spotify",
      sourceId: trackId,
      targetType: "lexicon",
      targetId: lexiconTrackId,
      score: best.score,
      confidence: best.confidence,
      method: best.method as "isrc" | "fuzzy" | "manual",
      breakdown: best.breakdown ? JSON.stringify(best.breakdown) : undefined,
      status,
      targetMeta,
      parkedAt: status === "pending" ? Date.now() : undefined,
    });

    // 6. Tag if confirmed
    let tagged = false;
    if (status === "confirmed") {
      tagged = await this.tagTrackFromPlaylists(lexiconTrackId, playlistRows);
    }

    return {
      status: status === "confirmed" ? "confirmed" : "pending",
      match: {
        lexiconTrackId,
        score: best.score,
        confidence: best.confidence,
        method: best.method,
      },
      tagged,
    };
  }

  // -------------------------------------------------------------------------
  // tagTrackFromPlaylists — tag a single confirmed track using playlist names
  // -------------------------------------------------------------------------

  private async tagTrackFromPlaylists(
    lexiconTrackId: string,
    playlistRows: Array<{ playlistName: string; playlistTags: string | null }>,
  ): Promise<boolean> {
    // Collect all tag segments from playlist names and manual tags
    const segments: string[] = [];

    for (const row of playlistRows) {
      const nameSegments = row.playlistName
        .split("/")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const seg of nameSegments) {
        if (!segments.includes(seg)) segments.push(seg);
      }

      if (row.playlistTags) {
        const manual = JSON.parse(row.playlistTags) as string[];
        for (const tag of manual) {
          if (!segments.includes(tag)) segments.push(tag);
        }
      }
    }

    if (segments.length === 0) return false;

    try {
      const lexicon = this.getLexiconService();
      const categoryConfig = this.config.lexicon.tagCategory;
      const category = await lexicon.ensureTagCategory(
        categoryConfig.name,
        categoryConfig.color,
      );

      const tagIds: string[] = [];
      for (const label of segments) {
        const tag = await lexicon.ensureTag(category.id, label);
        tagIds.push(tag.id);
      }

      await lexicon.setTrackCategoryTags(lexiconTrackId, category.id, tagIds);
      return true;
    } catch (err) {
      log.error(`Failed to tag track ${lexiconTrackId}: ${err}`);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // matchPlaylist — match all tracks, tag confirmed, park pending
  // -------------------------------------------------------------------------

  async matchPlaylist(playlistId: string): Promise<MatchPlaylistResult> {
    // 1. Fetch playlist metadata
    const playlist = this.deps.playlists.findById(playlistId);

    if (!playlist) {
      throw new Error(`Playlist not found: ${playlistId}`);
    }

    // 2. Fetch tracks for this playlist (ordered by position)
    const playlistTrackRows = this.deps.playlistTracks.findTrackIdsByPlaylistId(playlistId);
    const trackIds = playlistTrackRows.map((r) => r.trackId);

    // 3. Load all track rows for O(1) lookup
    const trackRows = this.deps.tracks.findAll();
    const trackMap = new Map(trackRows.map((t) => [t.id, t]));

    // 4. Get Lexicon tracks via service
    const lexicon = this.getLexiconService();
    const lexiconTracks = await lexicon.getTracks();

    // Convert Lexicon tracks to TrackInfo candidates
    const lexiconCandidates: TrackInfo[] = lexiconTracks.map((lt) => ({
      title: lt.title,
      artist: lt.artist,
      album: lt.album ?? undefined,
      durationMs: lt.durationMs ?? undefined,
    }));

    // Lexicon ID → TrackInfo for review UI
    const lexiconById = new Map<string, TrackInfo>();
    for (let i = 0; i < lexiconTracks.length; i++) {
      lexiconById.set(lexiconTracks[i].id, lexiconCandidates[i]);
    }

    // 5. Build the matcher + artist-token fast-path index (bg56)
    const matcher = createMatcher(
      this.config.matching,
      "lexicon",
      this.config.matching.lexiconWeights,
      this.config.matching.artistRejectThreshold,
    );
    const artistIndex = buildArtistTokenIndex(lexiconCandidates);

    // 6. Load existing matches from DB
    const existingMatches = this.deps.matches.findBySourceAndTargetType("spotify", "lexicon");

    // Confirmed: most recent confirmed match per source
    const confirmedBySource = new Map<(typeof existingMatches)[0]["sourceId"], (typeof existingMatches)[0]>();
    // User-rejected pairs (method='manual'): NEVER re-propose
    const userRejectedPairs = new Set<string>();
    // System-rejected pairs (low score): can be re-evaluated if score improves
    const systemRejectedPairs = new Set<string>();

    for (const m of existingMatches) {
      if (m.status === "confirmed") {
        const existing = confirmedBySource.get(m.sourceId);
        if (!existing || m.updatedAt > existing.updatedAt) {
          confirmedBySource.set(m.sourceId, m);
        }
      } else if (m.status === "rejected") {
        const key = `${m.sourceId}:${m.targetId}`;
        if (m.method === "manual") {
          userRejectedPairs.add(key);
        } else {
          systemRejectedPairs.add(key);
        }
      }
    }

    // 6b. Load completed downloads for placed-file matching
    const completedDownloads = this.deps.downloads.findCompletedWithFilePath();

    const placedFileByTrackId = new Map<string, string>();
    for (const d of completedDownloads) {
      placedFileByTrackId.set(d.trackId, d.filePath);
    }

    // Build Lexicon filename → track index for placed-file lookup
    const lexiconByFilename = new Map<string, number>();
    for (let i = 0; i < lexiconTracks.length; i++) {
      const fp = lexiconTracks[i].filePath;
      if (fp) {
        // Extract filename from Lexicon's full path (may have /Volumes/Macintosh HD prefix)
        const fname = fp.split("/").pop()?.toLowerCase();
        if (fname) lexiconByFilename.set(fname, i);
      }
    }

    // 7. Categorise each playlist track
    const confirmed: MatchedTrack[] = [];
    const pending: MatchedTrack[] = [];
    const notFound: Array<{ dbTrackId: string; track: TrackInfo }> = [];
    const newMatchRows: NewMatch[] = [];

    for (const dbTrackId of trackIds) {
      const row = trackMap.get(dbTrackId);
      if (!row) continue;

      const trackInfo: TrackInfo = {
        title: row.title,
        artist: row.artist,
        album: row.album ?? undefined,
        durationMs: row.durationMs,
        isrc: row.isrc ?? undefined,
        uri: row.spotifyUri ?? undefined,
      };

      // Reuse existing confirmed match
      const prev = confirmedBySource.get(dbTrackId);

      if (prev) {
        confirmed.push({
          dbTrackId,
          track: trackInfo,
          lexiconTrackId: prev.targetId,
          lexiconTrack: lexiconById.get(prev.targetId),
          score: prev.score,
          confidence: prev.confidence,
          method: prev.method,
        });
        continue;
      }

      // Check placed files: if we downloaded and moved a file for this track,
      // look for the corresponding Lexicon track by filename
      const placedPath = placedFileByTrackId.get(dbTrackId);
      if (placedPath) {
        const placedFilename = placedPath.split("/").pop()?.toLowerCase();
        if (placedFilename) {
          const lexIdx = lexiconByFilename.get(placedFilename);
          if (lexIdx !== undefined) {
            const lexTrack = lexiconTracks[lexIdx];
            const matched: MatchedTrack = {
              dbTrackId,
              track: trackInfo,
              lexiconTrackId: lexTrack.id,
              lexiconTrack: lexiconCandidates[lexIdx],
              score: 1.0,
              confidence: "high",
              method: "placed",
            };
            confirmed.push(matched);
            newMatchRows.push({
              sourceType: "spotify",
              sourceId: dbTrackId,
              targetType: "lexicon",
              targetId: lexTrack.id,
              score: 1.0,
              confidence: "high",
              method: "placed",
              status: "confirmed",
              targetMeta: JSON.stringify(lexiconCandidates[lexIdx]),
            });
            log.info(`Placed-file match: ${trackInfo.artist} - ${trackInfo.title} → Lexicon ${lexTrack.id}`);
            continue;
          }
        }
      }

      // Fast path (bg56): score only candidates sharing an artist token.
      // The token filter is exact-match, so it can miss fuzzy artist spellings
      // — anything short of a high-confidence hit falls back to the full scan,
      // keeping recall identical to a full scan by construction.
      const prefiltered = prefilterByArtistTokens(trackInfo, lexiconCandidates, artistIndex);
      let results =
        prefiltered.length > 0 ? matcher.match(trackInfo, prefiltered) : [];
      if (results.length === 0 || results[0].confidence !== "high") {
        results = matcher.match(trackInfo, lexiconCandidates);
      }

      // Find best result, re-evaluating rejected pairs if score improved
      const notFoundThreshold = this.config.matching.notFoundThreshold;
      // Near-miss parking (bg45): scores in [nearMiss, notFound) are close
      // enough that a version/artist-spelling difference is more likely than
      // a genuinely missing track — park for review instead of triggering
      // the search/download loop. Rejecting the review releases the track to
      // the normal download path.
      const nearMissThreshold = Math.min(
        this.config.matching.nearMissThreshold ?? 0.5,
        notFoundThreshold ?? 0.65,
      );
      let best: (typeof results)[0] | undefined;
      let lexiconTrackId: string | undefined;

      for (const candidate of results) {
        const lexIdx = lexiconCandidates.indexOf(candidate.candidate);
        const candidateId = lexIdx >= 0 ? lexiconTracks[lexIdx].id : undefined;
        const key = candidateId ? `${dbTrackId}:${candidateId}` : "";

        // User-rejected pairs: NEVER re-propose, skip unconditionally
        if (candidateId && userRejectedPairs.has(key)) {
          continue;
        }

        // System-rejected pairs: re-evaluate only if the score climbs back
        // to a genuine match (notFoundThreshold) — a system-rejected pair
        // still in the near-miss band stays rejected, it doesn't re-enter
        // review.
        if (candidateId && systemRejectedPairs.has(key)) {
          if (candidate.score >= notFoundThreshold) {
            best = candidate;
            lexiconTrackId = candidateId;
            break;
          }
          continue;
        }

        best = candidate;
        lexiconTrackId = candidateId;
        break;
      }

      if (!best || best.score < nearMissThreshold) {
        notFound.push({ dbTrackId, track: trackInfo });
        continue;
      }

      const matched: MatchedTrack = {
        dbTrackId,
        track: trackInfo,
        lexiconTrackId,
        lexiconTrack: lexiconTrackId ? lexiconById.get(lexiconTrackId) : undefined,
        score: best.score,
        confidence: best.confidence,
        method: best.method,
      };

      if (best.confidence === "high") {
        confirmed.push(matched);
      } else {
        // Both "review" and "low" confidence go to pending if above notFoundThreshold
        pending.push(matched);
      }

      // Build target metadata for review service
      const targetMeta = lexiconTrackId
        ? JSON.stringify(lexiconById.get(lexiconTrackId))
        : undefined;

      // Queue a new match row for persistence
      const matchStatus =
        best.confidence === "high"
          ? ("confirmed" as const)
          : ("pending" as const);

      if (lexiconTrackId) {
        newMatchRows.push({
          sourceType: "spotify",
          sourceId: dbTrackId,
          targetType: "lexicon",
          targetId: lexiconTrackId,
          score: best.score,
          confidence: best.confidence,
          method: best.method as "isrc" | "fuzzy" | "manual",
          breakdown: best.breakdown ? JSON.stringify(best.breakdown) : undefined,
          status: matchStatus,
          targetMeta,
          parkedAt: matchStatus === "pending" ? Date.now() : undefined,
        });
      }
    }

    // 8. Persist new matches
    for (const row of newMatchRows) {
      this.deps.matches.upsertWithConflict(row);
    }

    // 9. Tag confirmed tracks
    log.info(`Tagging ${confirmed.length} confirmed tracks for "${playlist.name}"`);
    const manualTags = playlist.tags ? JSON.parse(playlist.tags) as string[] : undefined;
    const tagFromName = playlist.tagFromName !== 0;
    const tagResult = await this.syncTags(playlist.name, confirmed, manualTags, { tagFromName });
    log.info(`Tag result: ${tagResult.tagged} tagged, ${tagResult.skipped} skipped`);

    // Emit tag event for Logs UI
    if (tagResult.tagged > 0) {
      emitJobEvent(
        playlistId,
        "job-done",
        "done",
        { playlistName: playlist.name, tagged: tagResult.tagged, skipped: tagResult.skipped },
        "lexicon_tag",
      );
    }

    // 10. Return result
    return {
      playlistName: playlist.name,
      confirmed,
      pending,
      notFound,
      total: trackIds.length,
      tagged: tagResult.tagged,
    };
  }

  // -------------------------------------------------------------------------
  // syncTags — tag confirmed tracks in Lexicon under configured category
  // -------------------------------------------------------------------------

  async syncTags(
    playlistName: string,
    confirmedTracks: MatchedTrack[],
    manualTags?: string[],
    options?: { tagFromName?: boolean },
  ): Promise<TagResult> {
    const tagFromName = options?.tagFromName !== false;

    // 1. Extract tag labels from playlist name (unless disabled)
    const segments = tagFromName
      ? playlistName.split("/").map((s) => s.trim()).filter(Boolean)
      : [];

    // 2. Merge manual tags (case-insensitive dedup, preserves first-seen case)
    if (manualTags) {
      const seen = new Set(segments.map((s) => s.toLowerCase()));
      for (const tag of manualTags) {
        const key = tag.toLowerCase();
        if (!seen.has(key)) {
          segments.push(tag);
          seen.add(key);
        }
      }
    }

    if (segments.length === 0) {
      return { tagged: 0, skipped: 0 };
    }

    const lexicon = this.getLexiconService();

    // 4-5. Ensure tag category exists
    const categoryConfig = this.config.lexicon.tagCategory;
    const category = await lexicon.ensureTagCategory(
      categoryConfig.name,
      categoryConfig.color,
    );

    // 6. Ensure each tag exists under the category
    const tagIds: string[] = [];
    for (const label of segments) {
      const tag = await lexicon.ensureTag(category.id, label);
      tagIds.push(tag.id);
    }

    // 7. Tag each confirmed track (category-scoped)
    // Also tag duplicate Lexicon tracks with the same filename (same file in multiple playlist folders)
    let tagged = 0;
    let skipped = 0;

    // Build filename → all Lexicon track IDs maps for duplicate detection
    // Match by both exact filename AND base name (without extension) to catch format variants
    const allLexiconTracks = await lexicon.getTracks();
    const filenameToIds = new Map<string, string[]>();
    const basenameToIds = new Map<string, string[]>();
    for (const lt of allLexiconTracks) {
      const fname = lt.filePath?.split("/").pop()?.toLowerCase();
      if (fname) {
        const ids = filenameToIds.get(fname) ?? [];
        ids.push(lt.id);
        filenameToIds.set(fname, ids);

        // Strip extension for format-variant matching (e.g. track.mp3 and track.flac)
        const dotIdx = fname.lastIndexOf(".");
        const base = dotIdx > 0 ? fname.slice(0, dotIdx) : fname;
        const baseIds = basenameToIds.get(base) ?? [];
        baseIds.push(lt.id);
        basenameToIds.set(base, baseIds);
      }
    }

    for (const track of confirmedTracks) {
      if (!track.lexiconTrackId) {
        skipped++;
        continue;
      }

      // Collect all Lexicon track IDs to tag: the primary match + any duplicates by filename
      const idsToTag = new Set<string>([track.lexiconTrackId]);

      // Find duplicates by exact filename AND by base name (format variants)
      const matchedTrack = allLexiconTracks.find(lt => lt.id === track.lexiconTrackId);
      if (matchedTrack?.filePath) {
        const fname = matchedTrack.filePath.split("/").pop()?.toLowerCase();
        if (fname) {
          // Exact filename duplicates (same file in different folders)
          for (const id of filenameToIds.get(fname) ?? []) idsToTag.add(id);

          // Base name duplicates (same track, different format: .mp3 vs .flac)
          const dotIdx = fname.lastIndexOf(".");
          const base = dotIdx > 0 ? fname.slice(0, dotIdx) : fname;
          for (const id of basenameToIds.get(base) ?? []) idsToTag.add(id);
        }
      }

      for (const lexId of idsToTag) {
        try {
          await lexicon.setTrackCategoryTags(lexId, category.id, tagIds);
          tagged++;
        } catch (err) {
          log.error(`Failed to tag track ${lexId}: ${err}`);
          skipped++;
        }
      }
    }

    return { tagged, skipped };
  }

  // -------------------------------------------------------------------------
  // dryRun — match and persist, but do NOT tag
  // -------------------------------------------------------------------------

  async dryRun(playlistId: string): Promise<MatchPlaylistResult> {
    // Same as matchPlaylist but without tagging
    const playlist = this.deps.playlists.findById(playlistId);

    if (!playlist) {
      throw new Error(`Playlist not found: ${playlistId}`);
    }

    const playlistTrackRows = this.deps.playlistTracks.findTrackIdsByPlaylistId(playlistId);
    const trackIds = playlistTrackRows.map((r) => r.trackId);

    const trackRows = this.deps.tracks.findAll();
    const trackMap = new Map(trackRows.map((t) => [t.id, t]));

    const lexicon = this.getLexiconService();
    const lexiconTracks = await lexicon.getTracks();

    const lexiconCandidates: TrackInfo[] = lexiconTracks.map((lt) => ({
      title: lt.title,
      artist: lt.artist,
      album: lt.album ?? undefined,
      durationMs: lt.durationMs ?? undefined,
    }));

    const lexiconById = new Map<string, TrackInfo>();
    for (let i = 0; i < lexiconTracks.length; i++) {
      lexiconById.set(lexiconTracks[i].id, lexiconCandidates[i]);
    }

    const matcher = createMatcher(
      this.config.matching,
      "lexicon",
      this.config.matching.lexiconWeights,
      this.config.matching.artistRejectThreshold,
    );

    const existingMatches = this.deps.matches.findBySourceAndTargetType("spotify", "lexicon");

    const confirmedBySource = new Map<string, (typeof existingMatches)[0]>();
    const rejectedPairs = new Set<string>();

    for (const m of existingMatches) {
      if (m.status === "confirmed") {
        const existing = confirmedBySource.get(m.sourceId);
        if (!existing || m.updatedAt > existing.updatedAt) {
          confirmedBySource.set(m.sourceId, m);
        }
      } else if (m.status === "rejected") {
        rejectedPairs.add(`${m.sourceId}:${m.targetId}`);
      }
    }

    const confirmed: MatchedTrack[] = [];
    const pendingArr: MatchedTrack[] = [];
    const notFound: Array<{ dbTrackId: string; track: TrackInfo }> = [];
    const newMatchRows: NewMatch[] = [];

    for (const dbTrackId of trackIds) {
      const row = trackMap.get(dbTrackId);
      if (!row) continue;

      const trackInfo: TrackInfo = {
        title: row.title,
        artist: row.artist,
        album: row.album ?? undefined,
        durationMs: row.durationMs,
        isrc: row.isrc ?? undefined,
        uri: row.spotifyUri ?? undefined,
      };

      const prev = confirmedBySource.get(dbTrackId);

      if (prev) {
        confirmed.push({
          dbTrackId,
          track: trackInfo,
          lexiconTrackId: prev.targetId,
          lexiconTrack: lexiconById.get(prev.targetId),
          score: prev.score,
          confidence: prev.confidence,
          method: prev.method,
        });
        continue;
      }

      const results = matcher.match(trackInfo, lexiconCandidates);

      let best: (typeof results)[0] | undefined;
      let lexiconTrackId: string | undefined;

      for (const candidate of results) {
        const lexIdx = lexiconCandidates.indexOf(candidate.candidate);
        const candidateId = lexIdx >= 0 ? lexiconTracks[lexIdx].id : undefined;

        if (candidateId && rejectedPairs.has(`${dbTrackId}:${candidateId}`)) {
          continue;
        }

        best = candidate;
        lexiconTrackId = candidateId;
        break;
      }

      if (!best) {
        notFound.push({ dbTrackId, track: trackInfo });
        continue;
      }

      const matched: MatchedTrack = {
        dbTrackId,
        track: trackInfo,
        lexiconTrackId,
        lexiconTrack: lexiconTrackId ? lexiconById.get(lexiconTrackId) : undefined,
        score: best.score,
        confidence: best.confidence,
        method: best.method,
      };

      // Near-miss parking (bg45): mirror matchPlaylist — low-confidence
      // matches at/above the near-miss floor park as pending instead of
      // being auto-rejected, so dry runs don't poison the rejection memory
      // against pairs the real run would park for review.
      const nearMissThreshold = Math.min(
        this.config.matching.nearMissThreshold ?? 0.5,
        this.config.matching.notFoundThreshold ?? 0.65,
      );
      const parksForReview =
        best.confidence === "review" ||
        (best.confidence === "low" && best.score >= nearMissThreshold);

      if (best.confidence === "high") {
        confirmed.push(matched);
      } else if (parksForReview) {
        pendingArr.push(matched);
      } else {
        notFound.push({ dbTrackId, track: trackInfo });
      }

      const targetMeta = lexiconTrackId
        ? JSON.stringify(lexiconById.get(lexiconTrackId))
        : undefined;

      const matchStatus =
        best.confidence === "high"
          ? ("confirmed" as const)
          : parksForReview
            ? ("pending" as const)
            : ("rejected" as const);

      if (lexiconTrackId) {
        newMatchRows.push({
          sourceType: "spotify",
          sourceId: dbTrackId,
          targetType: "lexicon",
          targetId: lexiconTrackId,
          score: best.score,
          confidence: best.confidence,
          method: best.method as "isrc" | "fuzzy" | "manual",
          breakdown: best.breakdown ? JSON.stringify(best.breakdown) : undefined,
          status: matchStatus,
          targetMeta,
          parkedAt: matchStatus === "pending" ? Date.now() : undefined,
        });
      }
    }

    // Persist matches (even in dry run, for cache/rejection memory)
    for (const row of newMatchRows) {
      this.deps.matches.upsertWithConflict(row);
    }

    // No tagging in dry run
    return {
      playlistName: playlist.name,
      confirmed,
      pending: pendingArr,
      notFound,
      total: trackIds.length,
      tagged: 0,
    };
  }
}
