import type { Config } from "../config.js";
import type { TrackInfo } from "../types/common.js";
import type {
  IMatchRepository,
  IMatchLabelRepository,
  ITrackRepository,
  IPlaylistRepository,
  IPlaylistTrackRepository,
  IDownloadRepository,
  IRejectionRepository,
} from "../ports/repositories.js";
import type { Match } from "../db/schema.js";
import { getDb } from "../db/client.js";
import * as schema from "../db/schema.js";
import { eq, and, sql } from "drizzle-orm";
import {
  DrizzleMatchRepository,
  DrizzleMatchLabelRepository,
  DrizzleTrackRepository,
  DrizzlePlaylistRepository,
  DrizzlePlaylistTrackRepository,
  DrizzleDownloadRepository,
  DrizzleRejectionRepository,
} from "../db/repositories/index.js";
import { buildFileKey } from "./download-service.js";
import { FuzzyMatchStrategy } from "../matching/fuzzy.js";
import { qualifiesForReviewParking } from "../matching/index.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PendingReview {
  matchId: string;
  /** crate-sync track id of the Spotify source (for links). */
  sourceTrackId: string;
  spotifyTrack: TrackInfo;
  /** The proposed counterpart: a Lexicon track, or a placed file's metadata. */
  lexiconTrack: TrackInfo;
  score: number;
  confidence: string;
  method: string;
  playlistName: string;
  parkedAt: number;
  /** "lexicon" for sync matches; "soulseek" for placed-file verification (bg57). */
  targetType: "lexicon" | "soulseek";
  /** Raw match target id (Lexicon track id for sync matches). */
  targetId: string;
  /** For placed-file reviews: where the file lives and why it was flagged. */
  filePath?: string;
  note?: string;
  /** Audio fingerprint outcome for placed-file reviews (bg57 pt3), when it ran. */
  fingerprint?: {
    /** confirmed = same recording; version = same song, other length. */
    status: "contradicted" | "inconclusive" | "confirmed" | "version";
    recording?: { artist: string; title: string };
    detail?: string;
  };
  /** Matcher sub-scores at decision time (bg58) — shows WHAT failed on near-misses. */
  breakdown?: {
    title: number;
    artist: number;
    album: number | null;
    duration: number;
    titleFallback?: string;
    artistUnknown?: boolean;
  };
}

export interface ReviewStats {
  pending: number;
  confirmed: number;
  rejected: number;
}

// ---------------------------------------------------------------------------
// Dependency injection
// ---------------------------------------------------------------------------

export interface ReviewServiceDeps {
  matches: IMatchRepository;
  /** Optional: labeled corpus of match decisions (bg58). */
  matchLabels?: IMatchLabelRepository;
  tracks: ITrackRepository;
  playlists: IPlaylistRepository;
  playlistTracks: IPlaylistTrackRepository;
  downloads: IDownloadRepository;
  /** Optional: rejection memory, written when a placed file is rejected (bg57). */
  rejections?: IRejectionRepository;
  /**
   * Optional: raw DB handle for queries with no repository port (bg66's
   * search-job queue/dedup). Absent in tests that hand-build a ReviewService
   * from bare repository mocks — those code paths just no-op.
   */
  db?: ReturnType<typeof getDb>;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class ReviewService {
  private matches: IMatchRepository;
  private matchLabels?: IMatchLabelRepository;
  private trackRepo: ITrackRepository;
  private playlistRepo: IPlaylistRepository;
  private playlistTrackRepo: IPlaylistTrackRepository;
  private downloadRepo: IDownloadRepository;
  private rejectionRepo?: IRejectionRepository;
  private db?: ReturnType<typeof getDb>;

  constructor(
    private config: Config,
    deps: ReviewServiceDeps,
  ) {
    this.matches = deps.matches;
    this.matchLabels = deps.matchLabels;
    this.trackRepo = deps.tracks;
    this.playlistRepo = deps.playlists;
    this.playlistTrackRepo = deps.playlistTracks;
    this.downloadRepo = deps.downloads;
    this.rejectionRepo = deps.rejections;
    this.db = deps.db;
  }

  /** Create a ReviewService from a raw DB handle (convenience factory). */
  static fromDb(config: Config, db?: ReturnType<typeof getDb>): ReviewService {
    const database = db ?? getDb();
    return new ReviewService(config, {
      matches: new DrizzleMatchRepository(database),
      matchLabels: new DrizzleMatchLabelRepository(database),
      tracks: new DrizzleTrackRepository(database),
      playlists: new DrizzlePlaylistRepository(database),
      playlistTracks: new DrizzlePlaylistTrackRepository(database),
      downloads: new DrizzleDownloadRepository(database),
      rejections: new DrizzleRejectionRepository(database),
      db: database,
    });
  }

  /**
   * Record a labeled example for the match corpus (bg58). A re-decided match
   * supersedes its earlier label. Labeling must never block the review
   * action itself — failures are swallowed.
   */
  private recordLabel(match: Match, label: "confirmed_good" | "false_positive"): void {
    if (!this.matchLabels) return;
    try {
      const trackRow = this.trackRepo.findById(match.sourceId);
      const expected: TrackInfo = trackRow
        ? {
            title: trackRow.title,
            artist: trackRow.artist,
            album: trackRow.album ?? undefined,
            durationMs: trackRow.durationMs,
            isrc: trackRow.isrc ?? undefined,
          }
        : { title: "", artist: "" };

      this.matchLabels.deleteByMatchId(match.id);
      this.matchLabels.insert({
        label,
        context: match.targetType === "soulseek" ? "post-download" : "lexicon",
        trackId: match.sourceId,
        expected: JSON.stringify(expected),
        candidate: match.targetMeta ?? JSON.stringify({ title: "", artist: "" }),
        score: match.score,
        breakdown: match.breakdown,
        method: match.method,
        source: "review",
        matchId: match.id,
      });
    } catch {
      // Corpus writes are best-effort
    }
  }

  /**
   * List all pending matches, optionally filtered by playlist.
   * Sorted by parkedAt ASC (FIFO).
   */
  async getPending(playlistId?: string): Promise<PendingReview[]> {
    // Pending spotify→lexicon sync matches + spotify→soulseek placed-file
    // verifications (bg57) reviewed through the same flow
    let matchRows = [
      ...this.matches.findByStatus("pending", "spotify", "lexicon"),
      ...this.matches.findByStatus("pending", "spotify", "soulseek"),
    ];

    // Filter by playlist if provided
    if (playlistId) {
      const ptRows = this.playlistTrackRepo.findTrackIdsByPlaylistId(playlistId);
      const trackIdSet = new Set(ptRows.map((r) => r.trackId));
      matchRows = matchRows.filter((m) => trackIdSet.has(m.sourceId));
    }

    // Sort by parkedAt ASC (oldest first)
    matchRows.sort((a, b) => (a.parkedAt ?? 0) - (b.parkedAt ?? 0));

    // Enrich with track details and playlist names
    const results: PendingReview[] = [];

    for (const match of matchRows) {
      // Load spotify track
      const trackRow = this.trackRepo.findById(match.sourceId);
      if (!trackRow) continue;

      const spotifyTrack: TrackInfo = {
        title: trackRow.title,
        artist: trackRow.artist,
        album: trackRow.album ?? undefined,
        durationMs: trackRow.durationMs,
        isrc: trackRow.isrc ?? undefined,
        uri: trackRow.spotifyUri ?? undefined,
      };

      // Build counterpart track from stored target metadata
      let lexiconTrack: TrackInfo;
      let filePath: string | undefined;
      let note: string | undefined;
      let fingerprint: PendingReview["fingerprint"];
      if (match.targetMeta) {
        const meta = JSON.parse(match.targetMeta) as Partial<TrackInfo> & {
          filePath?: string;
          verifyReason?: string;
          fingerprint?: PendingReview["fingerprint"];
        };
        lexiconTrack = {
          title: meta.title ?? "",
          artist: meta.artist ?? "",
          album: meta.album,
          durationMs: meta.durationMs,
        };
        filePath = meta.filePath;
        note = meta.verifyReason;
        fingerprint = meta.fingerprint;
      } else {
        lexiconTrack = { title: "", artist: "" };
      }

      // Resolve playlist name
      const playlistsForTrack = this.playlistTrackRepo.findPlaylistsForTrack(match.sourceId);
      const playlistName = playlistsForTrack[0]?.playlistName ?? "";

      let breakdown: PendingReview["breakdown"];
      if (match.breakdown) {
        try {
          breakdown = JSON.parse(match.breakdown);
        } catch {
          // Malformed breakdown is display-only — skip it
        }
      }

      results.push({
        matchId: match.id,
        sourceTrackId: match.sourceId,
        spotifyTrack,
        lexiconTrack,
        score: match.score,
        confidence: match.confidence,
        method: match.method,
        playlistName,
        parkedAt: match.parkedAt ?? 0,
        targetType: match.targetType === "soulseek" ? "soulseek" : "lexicon",
        targetId: match.targetId,
        filePath,
        note,
        fingerprint,
        breakdown,
      });
    }

    return results;
  }

  /** Confirm a single pending match. Idempotent on already-confirmed. */
  async confirm(matchId: string): Promise<void> {
    const match = this.matches.findById(matchId);

    if (!match) {
      throw new Error(`Match not found: ${matchId}`);
    }

    // Idempotent: already confirmed is a no-op
    if (match.status === "confirmed") return;

    if (match.status !== "pending") {
      throw new Error(`Unexpected match status: ${match.status}`);
    }

    this.matches.updateStatus(matchId, "confirmed");
    this.recordLabel(match, "confirmed_good");

    // A confirmed Lexicon link answers "which Lexicon track is this?" for the
    // whole track — retire any other pending Lexicon proposals (bg61).
    if (match.targetType === "lexicon") {
      this.supersedeSiblingPending(match.sourceType, match.sourceId, matchId);
    }

    // Placed-file verification (bg57): a confirm means "this file IS the
    // track" — settle the download's verdict manually.
    if (match.targetType === "soulseek") {
      try {
        this.downloadRepo.updateFields(match.targetId, {
          verifyStatus: "passed",
          verifyMethod: "manual",
          verifiedAt: Date.now(),
        });
      } catch {
        // Verdict bookkeeping must not block the confirm
      }
    }
  }

  /** Reject a single pending match and auto-queue a download. Idempotent on already-rejected. */
  async reject(matchId: string): Promise<void> {
    const match = this.matches.findById(matchId);

    if (!match) {
      throw new Error(`Match not found: ${matchId}`);
    }

    // Idempotent: already rejected is a no-op
    if (match.status === "rejected") return;

    if (match.status !== "pending") {
      throw new Error(`Unexpected match status: ${match.status}`);
    }

    this.matches.updateStatus(matchId, "rejected", { method: "manual" as const });
    // Label with the ORIGINAL method/score — the false positive being
    // recorded is the matcher's decision, not the manual override.
    this.recordLabel(match, "false_positive");

    // Placed-file verification (bg57): the user says this file is NOT the
    // track. Settle the verdict, remember the source file so re-search never
    // picks it again, and fall through to the re-download queue below.
    // The file itself is NEVER deleted here — only through the downloads UI.
    if (match.targetType === "soulseek") {
      try {
        this.downloadRepo.updateFields(match.targetId, {
          verifyStatus: "failed",
          verifyMethod: "manual",
          verifiedAt: Date.now(),
        });
        const dl = this.downloadRepo.findById(match.targetId);
        if (dl?.sourceKey && this.rejectionRepo) {
          this.rejectionRepo.insert({
            trackId: match.sourceId,
            context: "source_acquisition",
            fileKey: dl.sourceKey,
            reason: "User rejected placed file in review",
          });
        }
      } catch {
        // Verdict bookkeeping must not block the reject
      }
    }

    // Release the track to normal download search (bg66).
    this.queueSearchForTrack(match.sourceId);
  }

  /**
   * Release a track back to normal download search after a reject (manual
   * or rescore) by queuing a real "search" job — the SAME mechanism
   * playlist Re-scan uses (`src/jobs/handlers/lexicon-match.ts`). Previously
   * this wrote a bare `downloads` row (`status: "pending"`) that nothing in
   * the app ever polls or processes — a dead-code auto-queue found while
   * building bg63's rescore cleanup (89 such orphaned rows going back to
   * 2026-07-08, none of which ever triggered a real search; see bg66).
   * Deduplicates against an already queued/running search job for the
   * track, same check `lexicon-match.ts` uses. No-ops if the track isn't in
   * any playlist (a search job needs one for its payload) — shouldn't
   * happen for a track that just had a review match — or if this service
   * instance has no raw DB handle (hand-built repository mocks in tests).
   */
  private queueSearchForTrack(trackId: string): void {
    if (!this.db) return;
    const db = this.db;
    const existingJob = db
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.type, "search"),
          sql`${schema.jobs.status} IN ('queued', 'running')`,
          sql`json_extract(${schema.jobs.payload}, '$.trackId') = ${trackId}`,
        ),
      )
      .limit(1)
      .get();
    if (existingJob) return;

    const track = this.trackRepo.findById(trackId);
    if (!track) return;

    const playlist = this.playlistTrackRepo.findPlaylistsForTrack(trackId)[0];
    if (!playlist) return;

    db.insert(schema.jobs)
      .values({
        type: "search",
        status: "queued",
        priority: 3,
        payload: JSON.stringify({
          trackId,
          playlistId: playlist.playlistId,
          title: track.title,
          artist: track.artist,
          album: track.album ?? undefined,
          durationMs: track.durationMs,
          queryIndex: 0,
        }),
      })
      .run();
  }

  /**
   * Re-run the current matcher against every pending Lexicon match and
   * auto-reject the ones that no longer qualify — e.g. after a matcher/
   * config change like bg63's artist-reject gate leaves stale near-miss rows
   * behind (matching only ever writes NEW rows; it never revisits existing
   * pending ones). Unlike a real reject(), this is a system decision, not a
   * human one: the ORIGINAL method is kept (not "manual"), so the corpus
   * label correctly attributes the false positive to the matcher. A fresh
   * download is queued so the track isn't left stranded, same as a manual
   * reject. Matches that still qualify are left untouched — this never
   * auto-confirms anything a human hasn't seen.
   */
  async rescorePendingLexiconMatches(
    liveLexiconTracks: Map<string, { title: string; artist: string; album?: string; durationMs?: number }>,
  ): Promise<{ checked: number; rejected: number }> {
    const pending = this.matches.findByStatus("pending", "spotify", "lexicon");
    const matcher = new FuzzyMatchStrategy({
      autoAcceptThreshold: this.config.matching.autoAcceptThreshold,
      reviewThreshold: this.config.matching.reviewThreshold,
      context: "lexicon",
      weights: this.config.matching.lexiconWeights,
      artistRejectThreshold: this.config.matching.artistRejectThreshold,
    });

    let checked = 0;
    let rejected = 0;

    for (const match of pending) {
      // Dead targets are revalidate/cleanup's job, not ours.
      const candidate = liveLexiconTracks.get(match.targetId);
      if (!candidate) continue;

      const sourceRow = this.trackRepo.findById(match.sourceId);
      if (!sourceRow) continue;

      const source: TrackInfo = {
        title: sourceRow.title,
        artist: sourceRow.artist,
        album: sourceRow.album ?? undefined,
        durationMs: sourceRow.durationMs,
        isrc: sourceRow.isrc ?? undefined,
      };
      const candidateTrack: TrackInfo = {
        title: candidate.title,
        artist: candidate.artist,
        album: candidate.album,
        durationMs: candidate.durationMs,
      };

      checked++;
      const results = matcher.match(source, [candidateTrack]);
      const score = results.length > 0 ? results[0].score : 0;
      const breakdown = results.length > 0 ? results[0].breakdown : undefined;

      // Still qualifies under the current matcher (score bands + bg76's
      // near-miss title floor) — leave it for human review.
      if (results.length > 0 && qualifiesForReviewParking(score, breakdown, this.config.matching)) {
        continue;
      }

      this.matches.updateStatus(match.id, "rejected");
      this.recordLabel(match, "false_positive");
      this.queueSearchForTrack(match.sourceId);

      rejected++;
    }

    return { checked, rejected };
  }

  /**
   * Manually link a Spotify track to a chosen Lexicon track (bg45), bridging
   * gaps fuzzy matching can't (artist renames, alternate versions). Writes a
   * confirmed manual match, supersedes the pending near-miss the user was
   * reviewing, records both corpus labels, and ends the track's download loop.
   */
  async manualAssign(
    matchId: string,
    lexiconTrackId: string,
    lexiconTrack: { title: string; artist: string; album?: string; durationMs?: number },
  ): Promise<{ downloadsCleaned: number }> {
    const match = this.matches.findById(matchId);
    if (!match) {
      throw new Error(`Match not found: ${matchId}`);
    }
    if (match.status !== "pending") {
      throw new Error(`Unexpected match status: ${match.status}`);
    }

    const sourceId = match.sourceId;
    const targetMeta = JSON.stringify({
      title: lexiconTrack.title,
      artist: lexiconTrack.artist,
      album: lexiconTrack.album,
      durationMs: lexiconTrack.durationMs,
    });

    if (match.targetId === lexiconTrackId) {
      // Assigning the same target the near-miss proposed = confirming it
      this.matches.updateStatus(matchId, "confirmed", { method: "manual" as const });
      this.recordLabel({ ...match, method: "manual" }, "confirmed_good");
    } else {
      // Different target: the proposed near-miss was wrong (label it), retire
      // it as a user-rejected pair so the matcher never re-proposes it, and
      // upsert the chosen pair as a confirmed manual match.
      this.recordLabel(match, "false_positive");
      this.matches.updateStatus(matchId, "rejected", { method: "manual" as const });

      this.matches.upsertWithConflict({
        sourceType: "spotify",
        sourceId,
        targetType: "lexicon",
        targetId: lexiconTrackId,
        score: 1,
        confidence: "high",
        method: "manual",
        status: "confirmed",
        targetMeta,
      });

      const confirmedRow = this.matches
        .findBySourceIdAndTargetType("spotify", sourceId, "lexicon")
        .find((m) => m.targetId === lexiconTrackId);
      if (confirmedRow) this.recordLabel(confirmedRow, "confirmed_good");
    }

    // The manual link settles the track — retire any other pending Lexicon
    // proposals beyond the one just decided (bg61).
    this.supersedeSiblingPending(match.sourceType, sourceId, matchId);

    // End the download loop: link once, loop ends (mirrors the bg59 guard).
    const downloadsCleaned = this.downloadRepo.deleteActiveByTrackId(sourceId);
    return { downloadsCleaned };
  }

  /**
   * Retire pending Lexicon siblings once one Lexicon match is settled (bg61).
   * Kept as plain "rejected" with their ORIGINAL method — deliberately NOT
   * "manual" and NOT corpus-labeled: the user never judged these pairs, so
   * they must land in the re-evaluable system-rejected pool (re-proposable if
   * their score reaches notFoundThreshold on a future re-match), not in
   * never-re-propose user-rejection memory.
   */
  private supersedeSiblingPending(
    sourceType: string,
    sourceId: string,
    keepMatchId: string,
  ): number {
    const siblings = this.matches
      .findBySourceIdAndTargetType(sourceType, sourceId, "lexicon")
      .filter((m) => m.id !== keepMatchId && m.status === "pending");
    for (const s of siblings) {
      this.matches.updateStatus(s.id, "rejected");
    }
    return siblings.length;
  }

  /** Confirm multiple matches. Returns count of successful confirmations. */
  async bulkConfirm(matchIds: string[]): Promise<{ confirmed: number }> {
    let confirmed = 0;
    for (const id of matchIds) {
      try {
        await this.confirm(id);
        confirmed++;
      } catch {
        // Skip invalid or errored matches
      }
    }
    return { confirmed };
  }

  /** Reject multiple matches and auto-queue downloads. Returns counts. */
  async bulkReject(matchIds: string[]): Promise<{ rejected: number; downloadsQueued: number }> {
    let rejected = 0;
    let downloadsQueued = 0;
    for (const id of matchIds) {
      try {
        const match = this.matches.findById(id);

        if (!match) continue;
        if (match.status === "rejected") continue;

        await this.reject(id);
        rejected++;
        downloadsQueued++;
      } catch {
        // Skip
      }
    }
    return { rejected, downloadsQueued };
  }

  /** Get aggregate counts of matches by status. */
  async getStats(): Promise<ReviewStats> {
    return this.matches.getStats("spotify", "lexicon");
  }
}
