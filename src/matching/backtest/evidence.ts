/**
 * Evidence about one audio file on disk (bg88), as cached in a snapshot's
 * files.jsonl by scripts/backtest-evidence.ts, and the audio-proof verdict
 * derived from it. Pure: the cache is the only input.
 */

export interface FileEvidence {
  path: string;
  /** "library" = placed under the Lexicon download root; "slskd" = still in slskd's download dir. */
  root: "library" | "slskd";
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
