import { sqliteTable, text, integer, real, uniqueIndex } from "drizzle-orm/sqlite-core";
import { type InferSelectModel, type InferInsertModel } from "drizzle-orm";
import crypto from "node:crypto";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const uuid = () => crypto.randomUUID();
const now = () => Date.now();

const id = text("id")
  .primaryKey()
  .$defaultFn(uuid);

const createdAt = integer("created_at")
  .notNull()
  .$defaultFn(now);

const updatedAt = integer("updated_at")
  .notNull()
  .$defaultFn(now)
  .$onUpdateFn(now);

// ---------------------------------------------------------------------------
// playlists
// ---------------------------------------------------------------------------
export const playlists = sqliteTable("playlists", {
  id,
  spotifyId: text("spotify_id").unique(),
  name: text("name").notNull(),
  description: text("description"),
  snapshotId: text("snapshot_id"),
  isOwned: integer("is_owned"),
  ownerId: text("owner_id"),
  ownerName: text("owner_name"),
  tags: text("tags"),             // JSON string, e.g. '["techno","house"]'
  notes: text("notes"),
  pinned: integer("pinned").default(0),
  source: text("source"),           // "spotify" | "file" | "local"
  tagFromName: integer("tag_from_name").default(1),  // 1 = derive tags from playlist name segments
  brokenTracks: integer("broken_tracks").default(0),
  lastSynced: integer("last_synced"),
  /**
   * Set when a sync attempt for this playlist throws, cleared on the next
   * success (bg69) — distinguishes "sync is silently broken here" from
   * "just hasn't been touched in a while" for stale `lastSynced` values.
   */
  lastSyncError: text("last_sync_error"),
  lastSyncErrorAt: integer("last_sync_error_at"),
  /**
   * Lexicon playlist this playlist is pushed into (bg93). Resolved by name
   * once, then followed by id, so the Lexicon copy can be renamed or moved.
   */
  lexiconPlaylistId: text("lexicon_playlist_id"),
  createdAt,
  updatedAt,
});

// ---------------------------------------------------------------------------
// tracks
// ---------------------------------------------------------------------------
export const tracks = sqliteTable("tracks", {
  id,
  spotifyId: text("spotify_id").unique(),
  title: text("title").notNull(),
  artist: text("artist").notNull(),
  album: text("album"),
  durationMs: integer("duration_ms").notNull(),
  isrc: text("isrc"),
  spotifyUri: text("spotify_uri"),
  isLocal: integer("is_local").default(0),
  createdAt,
  updatedAt,
});

// ---------------------------------------------------------------------------
// playlist_tracks
// ---------------------------------------------------------------------------
export const playlistTracks = sqliteTable(
  "playlist_tracks",
  {
    id,
    playlistId: text("playlist_id")
      .notNull()
      .references(() => playlists.id),
    trackId: text("track_id")
      .notNull()
      .references(() => tracks.id),
    position: integer("position").notNull(),
    addedAt: integer("added_at"),
  },
  (table) => [
    uniqueIndex("playlist_track_uniq").on(table.playlistId, table.trackId),
  ],
);

// ---------------------------------------------------------------------------
// lexicon_tracks
// ---------------------------------------------------------------------------
export const lexiconTracks = sqliteTable("lexicon_tracks", {
  id,
  filePath: text("file_path").unique().notNull(),
  title: text("title").notNull(),
  artist: text("artist").notNull(),
  album: text("album"),
  durationMs: integer("duration_ms"),
  lastSynced: integer("last_synced").notNull(),
});

// ---------------------------------------------------------------------------
// matches
// ---------------------------------------------------------------------------
export const matches = sqliteTable("matches", {
  id,
  sourceType: text("source_type", { enum: ["spotify", "soulseek", "file"] }).notNull(),
  sourceId: text("source_id").notNull(),
  targetType: text("target_type", { enum: ["spotify", "lexicon", "soulseek"] }).notNull(),
  targetId: text("target_id").notNull(),
  score: real("score").notNull(),
  confidence: text("confidence", { enum: ["high", "review", "low"] }).notNull(),
  method: text("method", { enum: ["isrc", "fuzzy", "manual", "placed"] }).notNull(),
  status: text("status", { enum: ["pending", "confirmed", "rejected"] }).notNull(),
  targetMeta: text("target_meta"),  // JSON: { title, artist, album?, durationMs? }
  /** JSON MatchBreakdown captured at decision time (bg58) — sub-scores, weights, fallbacks. */
  breakdown: text("breakdown"),
  parkedAt: integer("parked_at"),
  createdAt,
  updatedAt,
}, (table) => [
  uniqueIndex("match_pair_uniq").on(
    table.sourceType, table.sourceId, table.targetType, table.targetId,
  ),
]);

// ---------------------------------------------------------------------------
// match_labels — labeled corpus of match decisions (bg58)
//
// Every manual confirm/reject (and later library_verify verdicts) records a
// labeled example with the full feature payload, so matcher changes can be
// evaluated against real historical outcomes. This is also the project's
// central false-match list: `rejections` stays the enforcement mechanism,
// this table is the evidence.
// ---------------------------------------------------------------------------
export const matchLabels = sqliteTable("match_labels", {
  id,
  label: text("label", { enum: ["false_positive", "confirmed_good"] }).notNull(),
  /** Matching context the decision was made in. */
  context: text("context", { enum: ["lexicon", "soulseek", "post-download"] }),
  /** Spotify-side track id, when known. */
  trackId: text("track_id"),
  /** JSON TrackInfo — the expected (Spotify) side. */
  expected: text("expected").notNull(),
  /** JSON TrackInfo — the candidate that was accepted/rejected (tags/path/lexicon meta). */
  candidate: text("candidate").notNull(),
  score: real("score"),
  /** JSON MatchBreakdown at decision time, when available. */
  breakdown: text("breakdown"),
  threshold: real("threshold"),
  strictness: text("strictness"),
  /** Match method (isrc/fuzzy/manual/placed) or verify method (tags/path/fingerprint). */
  method: text("method"),
  /** Where the label came from. */
  source: text("source", { enum: ["review", "library_verify", "manual", "backfill"] }).notNull(),
  /** Originating matches row, if any. */
  matchId: text("match_id"),
  /** Originating downloads row, if any. */
  downloadId: text("download_id"),
  createdAt,
});

// ---------------------------------------------------------------------------
// artist_aliases — renames/abbreviations the matcher treats as one artist (bg84)
//
// Loaded into src/matching/normalize.ts by getDb(); edit with
// `crate-sync aliases add|remove|list`.
// ---------------------------------------------------------------------------
export const artistAliases = sqliteTable("artist_aliases", {
  id,
  /** Name as found in tags ("OMD", "Cansei De Ser Sexy"). Unique. */
  alias: text("alias").notNull().unique(),
  /** Name the matcher should treat it as ("Orchestral Manoeuvres In The Dark"). */
  canonical: text("canonical").notNull(),
  note: text("note"),
  createdAt,
});

// ---------------------------------------------------------------------------
// downloads
// ---------------------------------------------------------------------------
export const downloads = sqliteTable("downloads", {
  id,
  trackId: text("track_id")
    .notNull()
    .references(() => tracks.id),
  playlistId: text("playlist_id").references(() => playlists.id),
  status: text("status", {
    enum: ["pending", "searching", "downloading", "validating", "moving", "done", "failed", "wishlisted"],
  }).notNull(),
  origin: text("origin", { enum: ["not_found", "review_rejected"] }).notNull().default("not_found"),
  filePath: text("file_path"),
  /** Which source found the track (e.g. "local:lossless", "soulseek"). */
  sourceId: text("source_id"),
  /** Source-specific key for the candidate (for rejection tracking). */
  sourceKey: text("source_key"),
  /**
   * JSON: source-specific metadata needed to track/resume the acquisition
   * (Soulseek: {username, filename, size, bitRate}). Replaces the legacy
   * slskd_username/slskd_filename columns.
   */
  sourceMeta: text("source_meta"),
  /**
   * JSON array of ranked Soulseek candidates ({filename,size,username,bitRate})
   * from the search that produced this download. On failure/timeout the next
   * untried candidate is attempted directly — no re-search needed.
   */
  candidates: text("candidates"),
  error: text("error"),
  /**
   * Verification verdict for the placed file (bg57). `passed` = clean
   * validation, `suspect` = placed but barely passed or validated on weak
   * evidence (unknown artist), `failed` = a later re-verification rejected it.
   */
  verifyStatus: text("verify_status", { enum: ["passed", "suspect", "failed"] }),
  verifyScore: real("verify_score"),
  verifyMethod: text("verify_method", { enum: ["tags", "path", "fingerprint", "manual"] }),
  /** JSON: sub-score breakdown, winning candidate, threshold, strictness, margin. */
  verifyDetail: text("verify_detail"),
  verifiedAt: integer("verified_at"),
  startedAt: integer("started_at"),
  completedAt: integer("completed_at"),
  wishlistRetries: integer("wishlist_retries").default(0),
  nextRetryAt: integer("next_retry_at"),
  /**
   * Version stand-in (iva7): this done file is another version than the
   * playlist asks (remix for original, live for studio…). It stays, and a
   * version-strict search keeps looking for the requested one.
   * searching → arrived (right version downloaded) → replaced (playlist
   * match moved to it; both files kept) | gave_up | skipped (ISRC says it
   * is the same recording).
   */
  upgrade: text("upgrade", { enum: ["searching", "arrived", "replaced", "gave_up", "skipped"] }),
  upgradeRetries: integer("upgrade_retries").default(0),
  upgradeNextAt: integer("upgrade_next_at"),
  /** JSON: { expected, found } version kinds and the found title. */
  upgradeDetail: text("upgrade_detail"),
  createdAt,
});

// ---------------------------------------------------------------------------
// jobs
// ---------------------------------------------------------------------------
export const jobs = sqliteTable("jobs", {
  id,
  type: text("type", {
    enum: [
      "spotify_sync",
      "lexicon_match",
      "search",
      "download",
      "download_scan",
      "validate",
      "lexicon_tag",
      "wishlist_run",
      "orphan_rescue",
      "library_verify",
    ],
  }).notNull(),
  status: text("status", {
    enum: ["queued", "running", "done", "failed"],
  }).notNull(),
  priority: integer("priority").notNull().default(0),
  // Earliest time (ms epoch) the job may be claimed. NULL = immediately.
  // Used to defer jobs (e.g. per-user download limit) without busy-looping.
  runAfter: integer("run_after"),
  payload: text("payload"), // JSON
  result: text("result"), // JSON
  error: text("error"),
  attempt: integer("attempt").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(3),
  parentJobId: text("parent_job_id"),
  startedAt: integer("started_at"),
  completedAt: integer("completed_at"),
  createdAt,
});

// ---------------------------------------------------------------------------
// rejections
// ---------------------------------------------------------------------------
export const rejections = sqliteTable(
  "rejections",
  {
    id,
    trackId: text("track_id")
      .notNull()
      .references(() => tracks.id),
    /**
     * Where the rejection originated. "source_acquisition" is the unified
     * context for all download-source rejections (the legacy
     * "soulseek_download" context was merged into it — file keys are
     * namespaced per source, so they can't collide).
     */
    context: text("context", { enum: ["source_acquisition"] }).notNull(),
    fileKey: text("file_key").notNull(), // source key or username:filepath
    reason: text("reason"),             // "validation_failed", "user_rejected", "wrong_track"
    // Cooldown expiry (ms epoch). NULL = permanent rejection (validation failure,
    // user rejection). Set = transient rejection (timeout, network error) that is
    // ignored once expired, so the candidate becomes eligible again.
    expiresAt: integer("expires_at"),
    createdAt,
  },
  (table) => [
    uniqueIndex("rejection_uniq").on(table.trackId, table.context, table.fileKey),
  ],
);

// ---------------------------------------------------------------------------
// sync_log
// ---------------------------------------------------------------------------
export const syncLog = sqliteTable("sync_log", {
  id,
  playlistId: text("playlist_id").references(() => playlists.id),
  action: text("action").notNull(),
  details: text("details"),
  createdAt,
});

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type Playlist = InferSelectModel<typeof playlists>;
export type NewPlaylist = InferInsertModel<typeof playlists>;

export type Track = InferSelectModel<typeof tracks>;
export type NewTrack = InferInsertModel<typeof tracks>;

export type PlaylistTrack = InferSelectModel<typeof playlistTracks>;
export type NewPlaylistTrack = InferInsertModel<typeof playlistTracks>;

export type LexiconTrack = InferSelectModel<typeof lexiconTracks>;
export type NewLexiconTrack = InferInsertModel<typeof lexiconTracks>;

export type Match = InferSelectModel<typeof matches>;
export type NewMatch = InferInsertModel<typeof matches>;

export type MatchLabel = InferSelectModel<typeof matchLabels>;
export type ArtistAliasRow = InferSelectModel<typeof artistAliases>;
export type NewMatchLabel = InferInsertModel<typeof matchLabels>;

export type Download = InferSelectModel<typeof downloads>;
export type NewDownload = InferInsertModel<typeof downloads>;

export type Job = InferSelectModel<typeof jobs>;
export type NewJob = InferInsertModel<typeof jobs>;

export type JobType = Job["type"];
export type JobStatus = Job["status"];

export type Rejection = InferSelectModel<typeof rejections>;
export type NewRejection = InferInsertModel<typeof rejections>;

export type SyncLogEntry = InferSelectModel<typeof syncLog>;
export type NewSyncLogEntry = InferInsertModel<typeof syncLog>;
