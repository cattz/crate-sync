/**
 * Evidence about one audio file on disk (bg88), as cached in a snapshot's
 * files.jsonl by scripts/backtest-evidence.ts, and the audio-proof verdict
 * derived from it. Pure: the cache is the only input.
 */
import {
  confidentRecordings,
  judgeRecordingsByStrings,
} from "../../services/fingerprint-service.js";
import type { CorpusTrack, TruthRow } from "./corpus.js";

export interface FileEvidence {
  path: string;
  /** "library" = placed under the Lexicon download root; "slskd" = still in slskd's download dir; "lexicon" = a Lexicon library file behind a review proposal. */
  root: "library" | "slskd" | "lexicon";
  size: number;
  mtimeMs: number;
  readable: boolean;
  durationMs?: number;
  codec?: string;
  /** kbps */
  bitrate?: number;
  lossless?: boolean;
  tags?: {
    title: string;
    artist: string;
    album?: string;
    albumArtist?: string;
    artists?: string[];
    isrc?: string[];
  };
  fingerprint?: string;
  fingerprintDurationS?: number;
  acoustid?: Array<{
    score: number;
    recordings: Array<{ id: string; title?: string; artists?: string[] }>;
  }>;
  /** MusicBrainz recording id → ISRCs, for the confident recordings. */
  isrcs?: Record<string, string[]>;
}

export type AudioProof =
  /** The file's audio (or its ISRC tag) carries the expected ISRC. */
  | "same-recording"
  /** The audio is identified, every identified recording has ISRCs, none is the expected one. */
  | "different-recording"
  /** Not identified, or identified without ISRCs to compare. */
  | "unknown";

const norm = (isrc: string) => isrc.replace(/[^A-Za-z0-9]/g, "").toUpperCase();

/**
 * Compare a file's audio identity to the expected ISRC. Deliberately
 * conservative on the negative side: one recording without ISRCs in
 * MusicBrainz is enough to stay "unknown", because the same audio often maps
 * to several recordings (album, single, compilation) with separate ISRCs,
 * and a reissue gets a new ISRC for identical audio.
 */
export function audioProof(evidence: FileEvidence, expectedIsrc: string | undefined): AudioProof {
  if (!expectedIsrc) return "unknown";
  const expected = norm(expectedIsrc);

  if (evidence.tags?.isrc?.some((i) => norm(i) === expected)) return "same-recording";

  const lists = Object.values(evidence.isrcs ?? {});
  if (lists.length === 0) return "unknown";
  if (lists.some((list) => list.some((i) => norm(i) === expected))) return "same-recording";
  if (lists.every((list) => list.length > 0)) return "different-recording";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Audio truth: link cached evidence to (track, file) pairs and judge them
// ---------------------------------------------------------------------------

export interface EvidenceLink {
  trackId: string;
  fileKey: string;
  evidence: FileEvidence;
}

/** A placed download: where the file went and which remote file it was. */
export interface PlacedFile {
  trackId: string;
  sourceKey: string | null;
  filePath: string | null;
}

const lastTwo = (path: string) =>
  path.split(/[\\/]+/).filter(Boolean).slice(-2).join("/").toLowerCase();

/**
 * Attach evidence to (track, remote file) pairs. Placed files link by their
 * recorded path. Files still in slskd's download dir link by the last two
 * path segments, the layout slskd keeps from the remote path; a local name
 * claimed by several remote files is ambiguous and left unlinked.
 */
export function linkEvidence(
  files: FileEvidence[],
  placed: PlacedFile[],
  truthRows: TruthRow[],
): EvidenceLink[] {
  const links = new Map<string, EvidenceLink>();
  const add = (trackId: string, fileKey: string, evidence: FileEvidence) =>
    links.set(`${trackId}\u0000${fileKey}`, { trackId, fileKey, evidence });

  const byPath = new Map(files.filter((f) => f.root === "library").map((f) => [f.path, f]));
  for (const p of placed) {
    if (!p.filePath || !p.sourceKey) continue;
    const evidence = byPath.get(p.filePath);
    if (evidence) add(p.trackId, p.sourceKey, evidence);
  }

  const byTail = new Map<string, FileEvidence | null>();
  for (const f of files) {
    if (f.root !== "slskd") continue;
    const tail = lastTwo(f.path);
    byTail.set(tail, byTail.has(tail) ? null : f);
  }
  // A local file must stand for ONE remote path (several users may share it).
  const remoteByTail = new Map<string, Set<string>>();
  const remotePath = (fileKey: string) => fileKey.slice(fileKey.indexOf(":") + 1);
  for (const row of truthRows) {
    const tail = lastTwo(remotePath(row.fileKey));
    const set = remoteByTail.get(tail) ?? new Set<string>();
    set.add(remotePath(row.fileKey).toLowerCase());
    remoteByTail.set(tail, set);
  }
  for (const row of truthRows) {
    const key = `${row.trackId}\u0000${row.fileKey}`;
    if (links.has(key)) continue;
    const tail = lastTwo(remotePath(row.fileKey));
    const evidence = byTail.get(tail);
    if (evidence && remoteByTail.get(tail)!.size === 1) add(row.trackId, row.fileKey, evidence);
  }

  return [...links.values()];
}

/**
 * Truth from audio alone, independent of any matcher score:
 * - gold good:   the audio (or its ISRC tag) carries the expected ISRC
 * - gold bad:    AcoustID confidently identifies a recording whose title and
 *                artist contradict the expected track (the live fingerprint
 *                check's "contradicted")
 * - silver bad:  identified as the same title under a different artist
 * - silver good: identified, title/artist agree, ISRC not confirmed (may
 *                still be another version of the same song)
 * Anything else is no verdict.
 */
export function recordingsOf(evidence: FileEvidence) {
  return confidentRecordings(
    (evidence.acoustid ?? []).map((r) => ({
      score: r.score,
      recordings: r.recordings.map((rec) => ({
        id: rec.id,
        title: rec.title,
        artists: rec.artists?.map((name) => ({ name })),
      })),
    })),
  );
}

export function audioTruth(link: EvidenceLink, track: CorpusTrack): TruthRow | null {
  const { evidence } = link;
  const base = { trackId: link.trackId, fileKey: link.fileKey };

  if (audioProof(evidence, track.isrc) === "same-recording") {
    return { ...base, verdict: "good", tier: "gold", kind: "audio:isrc" };
  }

  const recordings = recordingsOf(evidence);
  if (recordings.length === 0) return null;

  const expected = { title: track.title, artist: track.artist };
  // The live rule: title and artist both disagree with every identified recording.
  const live = judgeRecordingsByStrings(expected, recordings);
  // The strict rule adds the artist gate: same title, other artist contradicts.
  const strict = judgeRecordingsByStrings(expected, recordings, { requireArtist: true });

  if (strict.status === "confirmed") {
    return { ...base, verdict: "good", tier: "silver", kind: "audio:strings" };
  }
  if (live.status === "contradicted") {
    return { ...base, verdict: "bad", tier: "gold", kind: "audio:contradicted", reason: live.detail };
  }
  if (strict.status === "contradicted") {
    // Same title under another artist name: usually a namesake, sometimes an
    // alias the matcher does not know (TEED / Totally Enormous Extinct Dinosaurs).
    return { ...base, verdict: "bad", tier: "silver", kind: "audio:other-artist", reason: strict.detail };
  }
  return null;
}

/** Merge audio truth over existing rows: audio verdicts replace what they contradict or outrank. */
export function mergeAudioTruth(existing: TruthRow[], audio: TruthRow[]): TruthRow[] {
  const rank = { gold: 3, silver: 2, bronze: 1 } as const;
  const merged = new Map(existing.map((r) => [`${r.trackId}\u0000${r.fileKey}`, r]));
  for (const row of audio) {
    const key = `${row.trackId}\u0000${row.fileKey}`;
    const current = merged.get(key);
    // A human decision stays; otherwise the better-evidenced row wins.
    if (current?.tier === "gold" && !current.kind.startsWith("audio:")) continue;
    if (!current || rank[row.tier] >= rank[current.tier]) merged.set(key, row);
  }
  return [...merged.values()];
}
