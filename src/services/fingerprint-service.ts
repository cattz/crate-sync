/**
 * Audio-fingerprint verification (bg57 part 3).
 *
 * Independent evidence that a placed file IS the Spotify track: the audio
 * content is fingerprinted with Chromaprint's fpcalc, looked up on AcoustID,
 * and the identified MusicBrainz recording is compared to the expected track
 * by ISRC first (fetched from MusicBrainz), then by artist/title strings.
 *
 * Everything degrades gracefully: missing fpcalc binary, missing API key,
 * network failures, and AcoustID coverage gaps all yield "unavailable" or
 * "inconclusive" — never a false contradiction.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TrackInfo } from "../types/common.js";
import type { VerificationConfig } from "../config.js";
import { FuzzyMatchStrategy } from "../matching/fuzzy.js";
import { createLogger } from "../utils/logger.js";

const execFileAsync = promisify(execFile);
const log = createLogger("fingerprint");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Fingerprint {
  fingerprint: string;
  /** Decoded audio duration in seconds. */
  duration: number;
}

export interface AcoustidRecording {
  id: string; // MusicBrainz recording MBID
  title?: string;
  artists?: Array<{ name: string }>;
}

export interface AcoustidResult {
  score: number;
  recordings?: AcoustidRecording[];
}

export type FingerprintVerdictStatus =
  | "confirmed" // audio identifies as the expected track (ISRC or strings)
  | "contradicted" // audio confidently identifies as a DIFFERENT recording
  | "inconclusive" // no AcoustID result or ambiguous identification
  | "unavailable"; // fpcalc/API key missing or lookup failed

export interface FingerprintVerdict {
  status: FingerprintVerdictStatus;
  /** How the conclusion was reached. */
  via?: "isrc" | "strings";
  /** Best identified recording, when any. */
  recording?: { id: string; title: string; artist: string };
  detail?: string;
}

/** AcoustID match score below which results are ignored. */
const MIN_ACOUSTID_SCORE = 0.7;
/** String similarity at/above which the identified recording confirms. */
const CONFIRM_SIMILARITY = 0.7;
/** String similarity below which a confident identification contradicts. */
const CONTRADICT_SIMILARITY = 0.4;

// ---------------------------------------------------------------------------
// Pure verdict (shared with the backtest, bg88)
// ---------------------------------------------------------------------------

/**
 * Judge the expected track against the recordings AcoustID identified, by
 * title/artist strings. Pure: the live service and the backtest's cached
 * evidence both go through here.
 */
export function judgeRecordingsByStrings(
  expected: TrackInfo,
  recordings: AcoustidRecording[],
  options: {
    /**
     * Apply the matcher's artist gate and ignore recordings without artist
     * credits. Off in the live check, where a same-titled song by another
     * artist scores 0.55 on title alone and lands on "inconclusive". With it
     * on, that case is a contradiction. Used by the backtest's audio truth.
     */
    requireArtist?: boolean;
  } = {},
): FingerprintVerdict {
  const matcher = new FuzzyMatchStrategy({
    autoAcceptThreshold: 0.9,
    reviewThreshold: 0.7,
    // Weights over title/artist only — duration already matched by AcoustID
    weights: { title: 0.55, artist: 0.45, album: 0, duration: 0 },
    artistRejectThreshold: options.requireArtist ? 0.3 : undefined,
  });
  if (options.requireArtist) {
    // Uncredited recordings can neither confirm nor contradict.
    recordings = recordings.filter((r) => (r.artists?.length ?? 0) > 0);
    if (recordings.length === 0) {
      return { status: "inconclusive", detail: "Identified recordings carry no artist credit" };
    }
  }
  // bestSim starts at -1 so a recording that scores 0 (gated out by the
  // matcher — a completely different song) still registers as the best
  // identification and can contradict.
  let bestSim = -1;
  let bestRec: AcoustidRecording | undefined;
  for (const rec of recordings) {
    if (!rec.title) continue;
    const candidate: TrackInfo = {
      title: rec.title,
      artist: rec.artists?.map((a) => a.name).join(", ") ?? "",
    };
    const results = matcher.match(expected, [candidate]);
    const sim = results.length > 0 ? results[0].score : 0;
    if (sim > bestSim) {
      bestSim = sim;
      bestRec = rec;
    }
  }
  if (bestSim < 0) bestSim = 0;

  const recording = bestRec
    ? {
        id: bestRec.id,
        title: bestRec.title ?? "",
        artist: bestRec.artists?.map((a) => a.name).join(", ") ?? "",
      }
    : undefined;

  if (bestSim >= CONFIRM_SIMILARITY) {
    return { status: "confirmed", via: "strings", recording };
  }
  if (recording && bestSim < CONTRADICT_SIMILARITY) {
    return {
      status: "contradicted",
      recording,
      detail: `Audio identifies as "${recording.artist} - ${recording.title}" (similarity ${bestSim.toFixed(2)})`,
    };
  }
  return { status: "inconclusive", recording, detail: `Ambiguous similarity ${bestSim.toFixed(2)}` };
}

/** Confident AcoustID results' recordings, best first, capped like the live lookup. */
export function confidentRecordings(results: AcoustidResult[]): AcoustidRecording[] {
  return results
    .filter((r) => r.score >= MIN_ACOUSTID_SCORE && (r.recordings?.length ?? 0) > 0)
    .sort((a, b) => b.score - a.score)
    .flatMap((r) => r.recordings ?? [])
    .slice(0, 5);
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class FingerprintService {
  private readonly config: VerificationConfig;
  private lastAcoustidCall = 0;
  private lastMusicbrainzCall = 0;

  constructor(config: VerificationConfig) {
    this.config = config;
  }

  get isConfigured(): boolean {
    return Boolean(this.config.enabled && this.config.acoustidApiKey);
  }

  /** Run fpcalc on a file. Returns null when the binary is missing/fails. */
  async fingerprintFile(filePath: string): Promise<Fingerprint | null> {
    try {
      const { stdout } = await execFileAsync(
        this.config.fpcalcPath || "fpcalc",
        ["-json", filePath],
        { timeout: 30_000 },
      );
      const parsed = JSON.parse(stdout);
      if (!parsed.fingerprint || !parsed.duration) return null;
      return { fingerprint: parsed.fingerprint, duration: parsed.duration };
    } catch (err) {
      log.debug(`fpcalc failed`, { filePath, error: String(err) });
      return null;
    }
  }

  /** AcoustID lookup, rate-limited to ~3 req/s. Returns [] on failure. */
  async lookupAcoustid(fp: Fingerprint): Promise<AcoustidResult[]> {
    await this.throttle("acoustid", 350);
    try {
      const params = new URLSearchParams({
        client: this.config.acoustidApiKey,
        meta: "recordings",
        duration: String(Math.round(fp.duration)),
        fingerprint: fp.fingerprint,
      });
      const res = await fetch("https://api.acoustid.org/v2/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      if (!res.ok) {
        log.warn(`AcoustID lookup HTTP ${res.status}`);
        return [];
      }
      const body = (await res.json()) as { status: string; results?: AcoustidResult[] };
      if (body.status !== "ok") return [];
      return body.results ?? [];
    } catch (err) {
      log.warn(`AcoustID lookup failed`, { error: String(err) });
      return [];
    }
  }

  /** Fetch a recording's ISRCs from MusicBrainz (rate-limited to 1 req/s). */
  async fetchIsrcs(recordingId: string): Promise<string[]> {
    await this.throttle("musicbrainz", 1100);
    try {
      const res = await fetch(
        `https://musicbrainz.org/ws/2/recording/${recordingId}?inc=isrcs&fmt=json`,
        { headers: { "User-Agent": "crate-sync/1.0 (https://github.com/xabier/crate-sync)" } },
      );
      if (!res.ok) return [];
      const body = (await res.json()) as { isrcs?: string[] };
      return body.isrcs ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Verify a file against its expected track. See FingerprintVerdictStatus
   * for the semantics; a contradiction requires BOTH a confident AcoustID
   * identification AND clear string disagreement.
   */
  async verify(filePath: string, expected: TrackInfo): Promise<FingerprintVerdict> {
    if (!this.isConfigured) {
      return { status: "unavailable", detail: "Fingerprinting not configured" };
    }

    const fp = await this.fingerprintFile(filePath);
    if (!fp) {
      return { status: "unavailable", detail: "fpcalc unavailable or file unreadable" };
    }

    const results = await this.lookupAcoustid(fp);
    // Candidate recordings across confident results (an audio file often
    // maps to several recordings: original, compilation, remaster…)
    const recordings = confidentRecordings(results);
    if (recordings.length === 0) {
      return { status: "inconclusive", detail: "No confident AcoustID identification" };
    }

    // 1. ISRC comparison — strongest evidence
    if (expected.isrc) {
      for (const rec of recordings) {
        const isrcs = await this.fetchIsrcs(rec.id);
        if (isrcs.some((i) => i.toUpperCase() === expected.isrc!.toUpperCase())) {
          return {
            status: "confirmed",
            via: "isrc",
            recording: {
              id: rec.id,
              title: rec.title ?? "",
              artist: rec.artists?.map((a) => a.name).join(", ") ?? "",
            },
          };
        }
      }
    }

    // 2. String comparison against the identified recordings
    return judgeRecordingsByStrings(expected, recordings);
  }

  private async throttle(key: "acoustid" | "musicbrainz", minIntervalMs: number): Promise<void> {
    const last = key === "acoustid" ? this.lastAcoustidCall : this.lastMusicbrainzCall;
    const wait = last + minIntervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (key === "acoustid") this.lastAcoustidCall = Date.now();
    else this.lastMusicbrainzCall = Date.now();
  }
}
