const BASE = "/api";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }

  return res.json();
}

export const api = {
  // Playlists
  getPlaylists: () => request<Playlist[]>("/playlists"),
  getPlaylist: (id: string) => request<Playlist>(`/playlists/${id}`),
  getPlaylistTracks: (id: string) => request<Track[]>(`/playlists/${id}/tracks`),
  renamePlaylist: (id: string, name: string) =>
    request<{ ok: boolean }>(`/playlists/${id}/rename`, { method: "PUT", body: JSON.stringify({ name }) }),
  deletePlaylist: (id: string) =>
    request<{ ok: boolean }>(`/playlists/${id}`, { method: "DELETE" }),
  pushPlaylist: (id: string, options?: { confirmed?: boolean }) =>
    request<PushResult>(`/playlists/${id}/push`, {
      method: "POST",
      body: JSON.stringify(options ?? {}),
    }),
  pullPlaylist: (id: string) =>
    request<{ ok: boolean; added: number; updated: number; removed: number }>(`/playlists/${id}/pull`, { method: "POST" }),
  createLexiconPlaylist: (id: string) =>
    request<LexiconPlaylistResult>(`/playlists/${id}/lexicon`, { method: "POST" }),
  rescanPlaylist: (id: string) =>
    request<RescanResult>(`/playlists/${id}/rescan`, { method: "POST" }),
  updatePlaylistMeta: (id: string, meta: PlaylistMeta) =>
    request<{ ok: boolean }>(`/playlists/${id}`, { method: "PATCH", body: JSON.stringify(meta) }),
  mergePlaylists: (params: MergePlaylistsParams) =>
    request<MergePlaylistsResult>("/playlists/merge", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  bulkRename: (params: BulkRenameParams) =>
    request<BulkRenameResult>("/playlists/bulk-rename", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  bulkUpdateTags: (params: { playlistIds: string[]; addTags: string[]; removeTags: string[] }) =>
    request<{ ok: boolean; updated: number }>("/playlists/bulk-tags", {
      method: "PUT",
      body: JSON.stringify(params),
    }),
  repairPlaylist: (id: string) =>
    request<RepairReport>(`/playlists/${id}/repair`, { method: "POST" }),
  createRepaired: (id: string, acceptReview: string[]) =>
    request<RepairedPlaylist>(`/playlists/${id}/repair/create`, {
      method: "POST",
      body: JSON.stringify({ acceptReview }),
    }),
  acceptRepair: (id: string, repairedSpotifyId: string) =>
    request<{ ok: boolean }>(`/playlists/${id}/repair/accept`, {
      method: "POST",
      body: JSON.stringify({ repairedSpotifyId, deleteOriginal: true }),
    }),
  syncPlaylists: () =>
    request<SyncResult>("/playlists/sync", { method: "POST" }),
  importPlaylist: (params: { name: string; content: string; format: "m3u" | "csv" | "txt" }) =>
    request<{ ok: boolean; playlistId: string; added: number; duplicates: number }>("/playlists/import", {
      method: "POST",
      body: JSON.stringify(params),
    }),

  // Tracks
  getTracks: (q?: string) => request<Track[]>(`/tracks${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  getTrack: (id: string) => request<Track>(`/tracks/${id}`),
  getTrackLifecycle: (id: string) => request<TrackLifecycle>(`/tracks/${id}/lifecycle`),
  getTrackRejections: (id: string) => request<Rejection[]>(`/tracks/${id}/rejections`),

  // Review
  getReviewPending: () => request<PendingReviewItem[]>("/review"),
  getReviewStats: () => request<ReviewStats>("/review/stats"),
  confirmReview: (id: string) =>
    request<{ ok: boolean }>(`/review/${id}/confirm`, { method: "POST" }),
  rejectReview: (id: string) =>
    request<{ ok: boolean }>(`/review/${id}/reject`, { method: "POST" }),
  searchLexicon: (q: string) =>
    request<{ tracks: LexiconSearchTrack[] }>(`/review/lexicon-search?q=${encodeURIComponent(q)}`),
  assignReview: (id: string, track: LexiconSearchTrack) =>
    request<{ ok: boolean; downloadsCleaned: number }>(`/review/${id}/assign`, {
      method: "POST",
      body: JSON.stringify({
        lexiconTrackId: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
      }),
    }),
  bulkConfirmReviews: (ids: string[]) =>
    request<{ ok: boolean; count: number }>("/review/bulk", {
      method: "POST",
      body: JSON.stringify({ action: "confirm", matchIds: ids }),
    }),
  bulkRejectReviews: (ids: string[]) =>
    request<{ ok: boolean; count: number }>("/review/bulk", {
      method: "POST",
      body: JSON.stringify({ action: "reject", matchIds: ids }),
    }),

  // Matches
  getMatches: (status?: string) =>
    request<MatchWithTrack[]>(`/matches${status ? `?status=${status}` : ""}`),
  revalidateMatches: () =>
    request<{
      ok: boolean;
      checked: number;
      invalidated: number;
      cleaned: number;
      rescored: number;
      rescoreRejected: number;
      liveLexiconTracks: number;
    }>("/matches/revalidate", { method: "POST" }),

  // Downloads
  getDownloads: (status?: string) =>
    request<DownloadWithTrack[]>(`/downloads${status ? `?status=${status}` : ""}`),
  getRecentDownloads: () =>
    request<RecentDownload[]>("/downloads/recent"),
  clearDownloads: (status: "done" | "failed") =>
    request<{ deleted: number }>(`/downloads?status=${status}`, { method: "DELETE" }),
  deleteDownloadFile: (id: string) =>
    request<{ deleted: boolean; reason?: string }>(`/downloads/${id}/file`, { method: "DELETE" }),
  cleanEmptyDirs: () =>
    request<{ removed: number }>("/downloads/clean-empty-dirs", { method: "POST" }),
  rescueOrphanDownloads: () =>
    request<{ ok: boolean; jobId: string }>("/downloads/rescue", { method: "POST" }),
  verifyLibrary: (scope: "unverified" | "suspect" | "all" = "unverified") =>
    request<{ ok: boolean; jobId: string; scope: string }>("/downloads/verify", {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),

  // Matching corpus + eval
  getMatchingStats: () => request<MatchingStats>("/matching/stats"),
  getMatchingLabels: (limit = 50) => request<MatchingLabel[]>(`/matching/labels?limit=${limit}`),
  runMatcherEval: () => request<MatcherEvalReport>("/matching/eval", { method: "POST" }),

  // Wishlist
  getWishlist: () => request<WishlistItem[]>("/downloads/wishlist"),
  removeFromWishlist: (id: string) =>
    request<{ ok: boolean }>(`/downloads/${id}`, { method: "DELETE" }),
  retryWishlistItem: (id: string) =>
    request<{ ok: boolean; jobId: string }>(`/downloads/${id}/retry`, { method: "POST" }),
  runWishlist: () =>
    request<{ ok: boolean; jobId: string }>("/wishlist/run", { method: "POST" }),

  // Shelved (gave-up downloads)
  getShelved: () => request<ShelvedItem[]>("/downloads/shelved"),
  retryShelved: (ids: string[]) =>
    request<{ ok: boolean; requeued: number }>("/downloads/retry-shelved", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),

  // Held re-queues (bg91)
  getHeldRequeues: () => request<HeldReport>("/downloads/held"),
  releaseHeldRequeues: (playlists: { playlistId: string | null; count: number }[]) =>
    request<{ ok: boolean; requeued: number; changed: (string | null)[] }>("/downloads/held/release", {
      method: "POST",
      body: JSON.stringify({ playlists }),
    }),

  // Status
  getStatus: () => request<HealthStatus>("/status"),
  getConfig: () => request<AppConfig>("/status/config"),
  updateConfig: (config: Partial<AppConfig>) =>
    request<{ ok: boolean }>("/status/config", { method: "PUT", body: JSON.stringify(config) }),

  // Spotify auth
  startSpotifyLogin: () =>
    request<{ ok: boolean; authUrl?: string; error?: string }>("/status/spotify/login", { method: "POST" }),
  getSpotifyAuthStatus: () =>
    request<{ authenticated: boolean; pending: boolean }>("/status/spotify/auth-status"),
  spotifyLogout: () =>
    request<{ ok: boolean }>("/status/spotify/login", { method: "DELETE" }),

  // Soulseek
  connectSoulseek: (params: { slskdUrl: string; slskdApiKey: string }) =>
    request<{ ok: boolean; error?: string }>("/status/soulseek/connect", {
      method: "PUT",
      body: JSON.stringify(params),
    }),
  disconnectSoulseek: () =>
    request<{ ok: boolean }>("/status/soulseek/connect", { method: "DELETE" }),

  // Spotify playback (Review audition)
  spotifyPlay: (uri: string) =>
    request<{ ok: boolean }>("/spotify/play", { method: "POST", body: JSON.stringify({ uri }) }),
  spotifyPause: () =>
    request<{ ok: boolean }>("/spotify/pause", { method: "POST" }),

  // Sync
  syncTrack: (trackId: string) =>
    request<SyncTrackResult>(`/sync/track/${trackId}`, { method: "POST" }),
  startSync: (playlistId: string) =>
    request<{ syncId: string; jobId?: string }>(`/sync/${playlistId}`, { method: "POST" }),
  bulkSync: (playlistIds: string[]) =>
    request<{ ok: boolean; queued: number }>("/sync/bulk", {
      method: "POST",
      body: JSON.stringify({ playlistIds }),
    }),
  dryRunSync: (playlistId: string) =>
    request<DryRunResult>(`/sync/${playlistId}/dry-run`, { method: "POST" }),
  getSyncStatus: (syncId: string) => request<SyncStatus>(`/sync/${syncId}`),
  syncEvents: (syncId: string) => new EventSource(`${BASE}/sync/${syncId}/events`),

  // Jobs
  getJobs: (params?: { type?: string; status?: string; limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.type) qs.set("type", params.type);
    if (params?.status) qs.set("status", params.status);
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.offset) qs.set("offset", String(params.offset));
    const q = qs.toString();
    return request<JobListResponse>(`/jobs${q ? `?${q}` : ""}`);
  },
  getJob: (id: string) => request<JobDetail>(`/jobs/${id}`),
  getJobStats: () => request<JobStats>("/jobs/stats"),
  retryJob: (id: string) =>
    request<{ ok: boolean }>(`/jobs/${id}/retry`, { method: "POST" }),
  cancelJob: (id: string) =>
    request<{ ok: boolean }>(`/jobs/${id}`, { method: "DELETE" }),
  retryAllJobs: (type?: string) =>
    request<{ retried: number }>("/jobs/retry-all", {
      method: "POST",
      body: JSON.stringify({ type }),
    }),
  clearJobs: (status: "done" | "failed") =>
    request<{ deleted: number }>(`/jobs?status=${status}`, { method: "DELETE" }),
  jobEvents: () => new EventSource(`${BASE}/jobs/stream`),
};

// Types (mirrors API responses)

export interface Playlist {
  id: string;
  spotifyId: string | null;
  name: string;
  description: string | null;
  snapshotId: string | null;
  isOwned: number | null;
  ownerId: string | null;
  ownerName: string | null;
  tags: string | null;
  notes: string | null;
  source: string | null;
  tagFromName: number | null;
  pinned: number | null;
  brokenTracks: number | null;
  lastSynced: number | null;
  trackCount: number;
  /** Tracks with a confirmed spotify→lexicon match. */
  inLexicon: number;
  /** Earliest track added_at — lower bound on playlist age (null if no tracks). */
  firstTrackAddedAt: number | null;
  /** Set when a spotify_sync or lexicon_match job is currently queued/running for this playlist. */
  activeSyncJob: { type: "lexicon_match" | "spotify_sync"; status: "queued" | "running" } | null;
  createdAt: number;
  updatedAt: number;
}

export interface PlaylistMeta {
  tags?: string[];
  notes?: string;
  pinned?: boolean;
  tagFromName?: boolean;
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

export interface Track {
  id: string;
  spotifyId: string | null;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number;
  isrc: string | null;
  spotifyUri: string | null;
  isLocal: number | null;
  position?: number;
  trackStatus?: TrackStatus;
  createdAt: number;
  updatedAt: number;
}

export interface Match {
  id: string;
  sourceType: string;
  sourceId: string;
  targetType: string;
  targetId: string;
  score: number;
  confidence: "high" | "review" | "low";
  method: string;
  status: "pending" | "confirmed" | "rejected";
  /** JSON snapshot of the matched target ({title, artist, album?, durationMs?}). */
  targetMeta: string | null;
  parkedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface LexiconTrack {
  id: string;
  filePath: string;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number | null;
  lastSynced: number;
}

export interface MatchWithTrack extends Match {
  sourceTrack: Track | null;
  targetTrack: LexiconTrack | null;
}

export interface LexiconSearchTrack {
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
}

export interface PendingReviewItem {
  matchId: string;
  /** crate-sync track id of the Spotify source. */
  sourceTrackId?: string;
  spotifyTrack: Track;
  lexiconTrack: LexiconTrack;
  score: number;
  confidence: string;
  method: string;
  playlistName: string;
  parkedAt: number;
  /** "lexicon" for sync matches; "soulseek" for placed-file verification. */
  targetType?: "lexicon" | "soulseek";
  filePath?: string;
  note?: string;
  /** Audio fingerprint outcome for placed-file reviews, when it ran. */
  fingerprint?: {
    /** confirmed = same recording; version = same song, other length. */
    status: "contradicted" | "inconclusive" | "confirmed" | "version";
    recording?: { artist: string; title: string };
    detail?: string;
  };
  /** Matcher sub-scores at decision time — shows WHAT failed on near-misses. */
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
  /** Pending matches hidden from review: their Lexicon target no longer exists. */
  awaitingRematch?: number;
  confirmedToday: number;
  rejectedToday: number;
}

export interface Rejection {
  id: string;
  trackId: string;
  context: "lexicon_match" | "soulseek_download";
  fileKey: string | null;
  targetTrackId: string | null;
  reason: string | null;
  createdAt: number;
}

export interface DownloadWithTrack {
  id: string;
  trackId: string;
  playlistId: string | null;
  origin: "not_found" | "review_rejected";
  status: string;
  soulseekPath: string | null;
  filePath: string | null;
  slskdUsername: string | null;
  slskdFilename: string | null;
  error: string | null;
  verifyStatus: "passed" | "suspect" | "failed" | null;
  verifyScore: number | null;
  verifyMethod: "tags" | "path" | "fingerprint" | "manual" | null;
  verifyDetail: string | null;
  verifiedAt: number | null;
  /** Version stand-in state (iva7); null when the file is the requested version. */
  upgrade: "searching" | "arrived" | "replaced" | "gave_up" | "skipped" | null;
  upgradeRetries: number | null;
  upgradeNextAt: number | null;
  /** JSON: { expected, found, foundTitle, factor, arrivedId?, lexiconId? } */
  upgradeDetail: string | null;
  startedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  track: Track | null;
}

export interface HealthStatus {
  spotify: { ok: boolean; error?: string };
  lexicon: { ok: boolean; error?: string };
  soulseek: { ok: boolean; error?: string };
  database: { ok: boolean; playlists?: number; tracks?: number; matches?: number; downloads?: number; error?: string };
}

export interface AppConfig {
  matching: { autoAcceptThreshold: number; reviewThreshold: number; notFoundThreshold?: number; nearMissThreshold?: number; lexiconWeights?: { title: number; artist: number; album: number; duration: number }; soulseekWeights?: { title: number; artist: number; album: number; duration: number } };
  download: { formats: string[]; minBitrate: number; concurrency: number; validationStrictness: string };
  jobRunner?: { concurrency?: number; retentionDays?: number };
  soulseek?: { downloadTimeoutMs?: number };
  logging?: { level: string; file: boolean };
  sources?: { priority: string[]; local?: Record<string, { path: string; structure: string; formats: string[]; fileOp: string }> };
  verification?: { enabled: boolean; fpcalcPath: string; hasApiKey?: boolean; acoustidApiKey?: string };
}

export interface MatchingStats {
  labels: Array<{ label: "false_positive" | "confirmed_good"; source: string; count: number }>;
  verify: Array<{ status: string; count: number }>;
}

export interface MatchingLabel {
  id: string;
  label: "false_positive" | "confirmed_good";
  source: string;
  context: string | null;
  score: number | null;
  expected: { title: string; artist: string };
  candidate: { title: string; artist: string };
  createdAt: number;
}

export interface MatcherEvalOutcome {
  id: string;
  score: number;
  threshold: number;
  cause?: string;
  expected: string;
  candidate: string;
}

export interface MatcherEvalReport {
  total: number;
  falsePositives: {
    total: number;
    fixed: number;
    fooledCount: number;
    fooled: MatcherEvalOutcome[];
    byCause: Record<string, number>;
  };
  confirmedGood: {
    total: number;
    kept: number;
    regressedCount: number;
    regressed: MatcherEvalOutcome[];
  };
}

export interface DryRunResult {
  playlistName: string;
  found: MatchedTrack[];
  needsReview: MatchedTrack[];
  notFound: Array<{ dbTrackId: string; track: { title: string; artist: string } }>;
  total: number;
}

export interface MatchedTrack {
  dbTrackId: string;
  track: { title: string; artist: string };
  lexiconTrackId?: string;
  score: number;
  confidence: "high" | "review" | "low";
  method: string;
}

export interface SyncTrackResult {
  status: "confirmed" | "pending" | "not_found";
  match?: { lexiconTrackId: string; score: number; confidence: string; method: string };
  tagged: boolean;
}

export interface SyncStatus {
  syncId: string;
  playlistId: string;
  status: "running" | "done" | "error";
  eventCount: number;
}

export interface SyncResult {
  ok: boolean;
  added: number;
  updated: number;
  unchanged: number;
  /** Deleted on Spotify: local copies removed (names). */
  removed: string[];
  /** Deleted on Spotify: local playlists kept without a Spotify link (names). */
  unlinked: string[];
  /** Missing playlists left alone because too many were missing. */
  removalRefused: number;
}

// Track lifecycle

export interface TrackLifecycle {
  track: Track;
  playlists: Array<{ playlistId: string; position: number; playlistName: string }>;
  matches: Match[];
  downloads: DownloadWithTrack[];
  jobs: JobItem[];
}

// Job types

export interface JobItem {
  id: string;
  type: string;
  status: "queued" | "running" | "done" | "failed";
  priority: number;
  payload: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  error: string | null;
  attempt: number;
  maxAttempts: number;
  runAfter: number | null;
  parentJobId: string | null;
  startedAt: number | null;
  completedAt: number | null;
  createdAt: number;
}

export interface JobDetail extends JobItem {
  children: JobItem[];
}

export interface JobListResponse {
  jobs: JobItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface JobStats {
  byStatus: Record<string, number>;
  byType: Record<string, number>;
}

export interface RescanResult {
  ok: boolean;
  staleMatchesReset: number;
  phantomsCleaned: number;
  requeuedForDownload: number;
  awaitingLexiconImport: number;
  needsMatchReview: number;
  heldForDecision: number;
}

export interface LexiconPlaylistResult {
  ok: boolean;
  name: string;
  /** Linked Lexicon playlist id (bg93). */
  lexiconPlaylistId?: string;
  /** How the target was found: stored link, unambiguous name, or newly created. */
  linkedBy?: "stored" | "name" | "created";
  /** Tracks that actually landed in the Lexicon playlist (read back). */
  trackCount: number;
  /** Confirmed matches submitted. */
  requested: number;
  /** Matches whose Lexicon target no longer exists (reset for re-matching). */
  stale: number;
  skipped: number;
  warning?: string;
}

export interface PushResult {
  ok: boolean;
  renamed: boolean;
  descriptionUpdated: boolean;
  tracksAdded: number;
  tracksRemoved: number;
  message?: string;
  requiresConfirmation?: boolean;
  confirmationMessage?: string;
  /** True when this push created a brand-new Spotify playlist. */
  created?: boolean;
  /** Local tracks that couldn't be matched on Spotify and were skipped. */
  unmatched?: Array<{ title: string; artist: string }>;
}

export interface BulkRenameParams {
  pattern: string;
  replacement: string;
  dryRun: boolean;
  playlistIds?: string[];
}

export interface BulkRenamePreview {
  id: string;
  name: string;
  newName: string;
}

export type BulkRenameResult = BulkRenamePreview[];

export interface RecentDownload {
  id: string;
  trackTitle: string;
  trackArtist: string;
  playlistName: string | null;
  filePath: string | null;
  completedAt: number | null;
}

export interface MergePlaylistsParams {
  targetId: string;
  targetName?: string;
  sourceIds: string[];
  deleteSources?: boolean;
}

export interface MergePlaylistsResult {
  ok: boolean;
  targetId: string;
  added: number;
  duplicates: number;
  sourcesDeleted: number;
}

export interface WishlistItem {
  id: string;
  trackTitle: string;
  trackArtist: string;
  playlistName: string | null;
  wishlistRetries: number | null;
  nextRetryAt: number | null;
  error: string | null;
  createdAt: number;
}

/** Lost downloads the reconcile sweep held instead of re-queueing (bg91). */
export interface HeldRequeue {
  playlistId: string | null;
  playlistName: string | null;
  overCap: number;
  storageUnavailable: number;
  samplePath: string | null;
}

export interface HeldReport {
  checkedAt: number | null;
  held: HeldRequeue[];
  needsReview: number;
}

export interface ShelvedItem {
  id: string;
  trackTitle: string;
  trackArtist: string;
  playlistName: string | null;
  wishlistRetries: number | null;
  error: string | null;
  completedAt: number | null;
}

export interface RepairReplacedTrack {
  original: { id: string; title: string; artist: string };
  replacement: { spotifyUri: string; title: string; artist: string; spotifyId: string };
  durationDiff: number | null;
}

export interface RepairReviewTrack extends RepairReplacedTrack {
  reasons: string[];
}

export interface RepairNotFoundTrack {
  id: string;
  title: string;
  artist: string;
}

export interface RepairedPlaylist {
  spotifyId: string;
  name: string;
  added: number;
  missing: number;
}

export interface RepairReport {
  replaced: RepairReplacedTrack[];
  review: RepairReviewTrack[];
  notFound: RepairNotFoundTrack[];
  failed: Array<RepairNotFoundTrack & { error: string }>;
  kept: number;
  total: number;
}
