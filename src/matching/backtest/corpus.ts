/**
 * Backtest corpus (bg88): frozen past data a matching strategy is replayed
 * against. A snapshot directory holds
 *
 * - tracks.jsonl    expected side (Spotify track) for every track involved
 * - searches.jsonl  full slskd search responses, joined to the track whose
 *                   query produced them (prefiltered, see TITLE_GATE note)
 * - truth.jsonl     what we know about individual (track, file) pairs
 *
 * Everything here is pure: builders take rows in and return rows out, so the
 * snapshot script only does I/O and the logic is unit-tested.
 */
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { extname } from "node:path";
import type { TrackInfo } from "../../types/common.js";
import type { SlskdFile } from "../../types/soulseek.js";
import { FuzzyMatchStrategy } from "../fuzzy.js";
import { trackInfoCandidatesFromFilename } from "../filename-candidates.js";
import { parseRejectionReason, RANKING_LABEL_SCORE_MARGIN } from "../label-backfill.js";
import { generateSearchQueries } from "../../search/query-builder.js";
import { buildFileKey } from "../ranking.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CorpusTrack {
  id: string;
  title: string;
  artist: string;
  album?: string;
  durationMs: number;
  isrc?: string;
}

export interface CorpusSearch {
  trackId: string;
  /** Query strategy label that produced this search ("full", "title-only"…). */
  label: string;
  query: string;
  searchId: string;
  startedAt: string;
  /** Which slskd database the search came from (e.g. "202611"). */
  source: string;
  /** Files slskd returned, before the title-gate prefilter. */
  totalFiles: number;
  files: SlskdFile[];
}

export type TruthVerdict = "good" | "bad";

/**
 * How far a truth row can be trusted:
 * - gold:   a human decision, or audio proof (fingerprint → ISRC)
 * - silver: independent evidence the matcher score did not produce (embedded
 *           tags naming another artist, measured duration far off, clean
 *           tag-verified placement)
 * - bronze: the verifier's own score verdict. Circular for judging a
 *           matcher, so excluded from scoring by default.
 */
export type TruthTier = "gold" | "silver" | "bronze";

export interface TruthRow {
  trackId: string;
  /** `username:remote\path`, same key as the rejections table. */
  fileKey: string;
  verdict: TruthVerdict;
  tier: TruthTier;
  /** Where the verdict came from (rejection kind, verify method…). */
  kind: string;
  reason?: string;
  /** Measured duration of the file, when the rejection reason recorded it. */
  durationS?: number;
}

// ---------------------------------------------------------------------------
// slskd search responses
// ---------------------------------------------------------------------------

/** Shape of slskd's `Searches.ResponsesJson` (PascalCase, one per user). */
interface RawResponse {
  Username: string;
  HasFreeUploadSlot?: boolean;
  QueueLength?: number;
  UploadSpeed?: number;
  Files?: Array<{
    Filename: string;
    Size: number;
    BitRate?: number | null;
    SampleRate?: number | null;
    BitDepth?: number | null;
    Length?: number | null;
    Code?: number | string;
  }>;
}

/** Mirror of SoulseekService.flattenSearchResponse for the stored JSON. */
export function flattenStoredResponses(responsesJson: string): SlskdFile[] {
  const raw = JSON.parse(responsesJson) as RawResponse[];
  const files: SlskdFile[] = [];
  for (const response of raw ?? []) {
    for (const file of response.Files ?? []) {
      files.push({
        filename: file.Filename,
        size: file.Size,
        bitRate: file.BitRate ?? undefined,
        sampleRate: file.SampleRate ?? undefined,
        bitDepth: file.BitDepth ?? undefined,
        length: file.Length ?? undefined,
        username: response.Username,
        code: String(file.Code ?? ""),
        hasFreeUploadSlot: response.HasFreeUploadSlot,
        queueLength: response.QueueLength,
        uploadSpeed: response.UploadSpeed,
      });
    }
  }
  return files;
}

const AUDIO_EXTENSIONS = new Set([
  "mp3", "flac", "wav", "aiff", "aif", "m4a", "ogg", "opus", "wma", "ape", "alac",
]);

/**
 * TITLE_GATE prefilter. A title-only search for "Home" returns thousands of
 * unrelated files; scoring them all on every backtest run would make runs
 * take minutes. The corpus keeps only audio files whose path-derived title
 * passes the matcher's title gate (0.3) with artist and duration ignored —
 * the set every ranking strategy starts from. A strategy that LOOSENS the
 * title gate needs a corpus rebuilt without this filter.
 */
const titleGateMatcher = new FuzzyMatchStrategy({
  autoAcceptThreshold: 0.9,
  reviewThreshold: 0.7,
  context: "soulseek",
  artistRejectThreshold: 0,
});

export function passesTitleGate(file: SlskdFile, title: string): boolean {
  const ext = extname(file.filename).toLowerCase().slice(1);
  if (!AUDIO_EXTENSIONS.has(ext)) return false;
  const candidates = trackInfoCandidatesFromFilename(file.filename).map((c) => ({
    ...c,
    artist: "",
    album: undefined,
  }));
  return titleGateMatcher.match({ title, artist: "" }, candidates).length > 0;
}

/**
 * Index every query a track would have searched for, so a stored slskd
 * search can be attributed to its track(s) by its exact search text.
 */
export function buildQueryIndex(
  tracks: CorpusTrack[],
): Map<string, Array<{ trackId: string; label: string }>> {
  const index = new Map<string, Array<{ trackId: string; label: string }>>();
  for (const track of tracks) {
    const info: TrackInfo = { title: track.title, artist: track.artist, durationMs: track.durationMs };
    for (const { label, query } of generateSearchQueries(info)) {
      const list = index.get(query) ?? [];
      list.push({ trackId: track.id, label });
      index.set(query, list);
    }
  }
  return index;
}

// ---------------------------------------------------------------------------
// Truth
// ---------------------------------------------------------------------------

export interface RejectionRow {
  trackId: string;
  fileKey: string;
  reason: string | null;
  expiresAt: number | null;
}

export interface PlacedRow {
  trackId: string;
  sourceId: string | null;
  sourceKey: string | null;
  status: string;
  verifyStatus: string | null;
  verifyMethod: string | null;
}

/**
 * Turn rejection memory and placed downloads into truth rows.
 *
 * Transient rejections (timeouts, network errors) say nothing about the file
 * and are skipped. When a pair has both verdicts (placed, later rejected by
 * the user) the rejection wins: it is the later, better-informed decision.
 */
export function buildTruth(rejections: RejectionRow[], placed: PlacedRow[]): TruthRow[] {
  const truth = new Map<string, TruthRow>();
  const key = (r: { trackId: string; fileKey: string }) => `${r.trackId}\u0000${r.fileKey}`;

  for (const d of placed) {
    if (d.status !== "done" || d.sourceId !== "soulseek" || !d.sourceKey) continue;
    let tier: TruthTier = "bronze";
    if (d.verifyStatus === "passed" && (d.verifyMethod === "fingerprint" || d.verifyMethod === "manual")) {
      tier = "gold";
    } else if (d.verifyStatus === "passed" && d.verifyMethod === "tags") {
      tier = "silver";
    }
    const row: TruthRow = {
      trackId: d.trackId,
      fileKey: d.sourceKey,
      verdict: "good",
      tier,
      kind: `placed:${d.verifyStatus ?? "unverified"}:${d.verifyMethod ?? "none"}`,
    };
    truth.set(key(row), row);
  }

  for (const r of rejections) {
    if (r.expiresAt != null) continue; // transient cooldown
    const reason = r.reason ?? "";
    let tier: TruthTier = "bronze";
    let kind = "validation";
    let durationS: number | undefined;
    if (/^User rejected/i.test(reason)) {
      tier = "gold";
      kind = "user-rejected";
    } else {
      const parsed = parseRejectionReason(reason);
      if (parsed?.kind === "tag-contradiction") {
        tier = "silver";
        kind = "tag-contradiction";
      } else if (parsed?.kind === "duration") {
        tier = "silver";
        kind = "duration";
        durationS = parsed.gotS;
      } else if (parsed?.kind === "score") {
        // Far below threshold with tags present: the tags name another song.
        // Near the threshold it may be a genuine match narrowly refused.
        const far = parsed.threshold - parsed.score >= RANKING_LABEL_SCORE_MARGIN;
        tier = far && parsed.tags ? "silver" : "bronze";
        kind = "score";
      }
    }
    const row: TruthRow = {
      trackId: r.trackId,
      fileKey: r.fileKey,
      verdict: "bad",
      tier,
      kind,
      reason: reason.slice(0, 200) || undefined,
      durationS,
    };
    truth.set(key(row), row);
  }

  return [...truth.values()];
}

/** Source name of the episodes rebuilt from truth rows alone. */
export const HISTORY_SOURCE = "history";

/**
 * Low-fidelity episodes from truth alone. Full search responses only exist
 * for the days slskd still had when a snapshot was cut, but every file that
 * was ever downloaded and judged is in the truth. One synthetic search per
 * track lists those files: path and uploader only, no size or bitrate, and a
 * length only where a duration rejection recorded the measured one.
 *
 * Good for strategies that read the path (folder artists, version tokens);
 * blind to anything that needs slskd attributes, and to files a strategy
 * would newly pick. Reported separately from real search episodes.
 */
export function historySearches(truthRows: TruthRow[]): CorpusSearch[] {
  const byTrack = new Map<string, TruthRow[]>();
  for (const row of truthRows) {
    const list = byTrack.get(row.trackId) ?? [];
    list.push(row);
    byTrack.set(row.trackId, list);
  }
  const searches: CorpusSearch[] = [];
  for (const [trackId, rows] of byTrack) {
    const files: SlskdFile[] = [];
    for (const row of rows) {
      const sep = row.fileKey.indexOf(":");
      if (sep <= 0) continue;
      files.push({
        username: row.fileKey.slice(0, sep),
        filename: row.fileKey.slice(sep + 1),
        size: 0,
        code: "",
        length: row.durationS,
      });
    }
    if (files.length === 0) continue;
    searches.push({
      trackId,
      label: "full",
      query: "",
      searchId: `history-${trackId}`,
      startedAt: "",
      source: HISTORY_SOURCE,
      totalFiles: files.length,
      files,
    });
  }
  return searches;
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export async function* readJsonl<T>(path: string): AsyncGenerator<T> {
  if (!existsSync(path)) return;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim()) yield JSON.parse(line) as T;
  }
}

/** One track's searches from one slskd database, keyed by strategy label. */
export interface Episode {
  track: CorpusTrack;
  source: string;
  byLabel: Map<string, CorpusSearch>;
  /** fileKey → truth, including size-propagated rows. */
  truth: Map<string, TruthRow & { propagated?: boolean }>;
}

/**
 * Group searches into episodes and attach truth. Truth propagates to files
 * that are byte-identical in size (and extension) to a judged file in the
 * same episode: the same rip shared by another user. Sizes claimed by both a
 * good and a bad file are left unjudged.
 */
export function buildEpisodes(
  tracks: CorpusTrack[],
  searches: CorpusSearch[],
  truthRows: TruthRow[],
  tiers: Set<TruthTier>,
): Episode[] {
  const trackById = new Map(tracks.map((t) => [t.id, t]));
  const truthByTrack = new Map<string, Map<string, TruthRow>>();
  for (const row of truthRows) {
    if (!tiers.has(row.tier)) continue;
    const map = truthByTrack.get(row.trackId) ?? new Map<string, TruthRow>();
    map.set(row.fileKey, row);
    truthByTrack.set(row.trackId, map);
  }

  const episodes = new Map<string, Episode>();
  for (const search of searches) {
    const track = trackById.get(search.trackId);
    if (!track) continue;
    const id = `${search.trackId}\u0000${search.source}`;
    let episode = episodes.get(id);
    if (!episode) {
      episode = { track, source: search.source, byLabel: new Map(), truth: new Map() };
      episodes.set(id, episode);
    }
    // Several searches for one label: keep the richest (latest on a tie).
    const existing = episode.byLabel.get(search.label);
    if (
      !existing ||
      search.files.length > existing.files.length ||
      (search.files.length === existing.files.length && search.startedAt > existing.startedAt)
    ) {
      episode.byLabel.set(search.label, search);
    }
  }

  for (const episode of episodes.values()) {
    const direct = truthByTrack.get(episode.track.id);
    if (!direct) continue;
    const bySize = new Map<string, TruthRow | null>();
    const files = [...episode.byLabel.values()].flatMap((s) => s.files);
    for (const file of files) {
      const row = direct.get(buildFileKey(file.username, file.filename));
      if (!row) continue;
      episode.truth.set(row.fileKey, row);
      if (file.size > 0) {
        const sizeKey = `${file.size}${extname(file.filename).toLowerCase()}`;
        const seen = bySize.get(sizeKey);
        if (seen === undefined) bySize.set(sizeKey, row);
        else if (seen && seen.verdict !== row.verdict) bySize.set(sizeKey, null);
      }
    }
    for (const file of files) {
      const fileKey = buildFileKey(file.username, file.filename);
      if (episode.truth.has(fileKey)) continue;
      const twin = bySize.get(`${file.size}${extname(file.filename).toLowerCase()}`);
      if (twin) episode.truth.set(fileKey, { ...twin, fileKey, propagated: true });
    }
  }

  return [...episodes.values()];
}
