/**
 * Collects FileEvidence for one audio file (bg88): tags, measured duration,
 * Chromaprint fingerprint, AcoustID results and MusicBrainz ISRCs. Shared by
 * the evidence cache builder and the review audio check. Reads only.
 */
import { parseFile } from "music-metadata";
import { FingerprintService, type AcoustidResult } from "../../services/fingerprint-service.js";
import type { FileEvidence } from "./evidence.js";

export interface CollectorOptions {
  acoustidApiKey: string;
  fpcalcPath: string;
  /** false = tags and fingerprint only. */
  network: boolean;
  /** MusicBrainz recording id → ISRCs; mutated as recordings are looked up. */
  isrcCache: Record<string, string[]>;
}

export interface Collected {
  /** null when the AcoustID lookup failed: must not be cached as "not identified". */
  row: FileEvidence | null;
  identified: boolean;
}

export function createEvidenceCollector(opts: CollectorOptions) {
  // Ignores `verification.enabled`: evidence is collected on request, the
  // toggle only governs the live pipeline.
  const fingerprints = new FingerprintService({
    enabled: true,
    acoustidApiKey: opts.acoustidApiKey,
    fpcalcPath: opts.fpcalcPath,
  });
  const canLookup = opts.network && Boolean(opts.acoustidApiKey);

  /**
   * AcoustID lookup that tells "no match" ([]) from "request failed" (null).
   * FingerprintService.lookupAcoustid returns [] for both, which is right for
   * the live pipeline (never a false contradiction) but would poison a cache.
   */
  async function lookupWithRetry(fp: { fingerprint: string; duration: number }): Promise<AcoustidResult[] | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise((r) => setTimeout(r, 350 + attempt * 2000));
      try {
        const res = await fetch("https://api.acoustid.org/v2/lookup", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client: opts.acoustidApiKey,
            meta: "recordings",
            duration: String(Math.round(fp.duration)),
            fingerprint: fp.fingerprint,
          }).toString(),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) continue;
        const body = (await res.json()) as { status: string; results?: AcoustidResult[] };
        if (body.status === "ok") return body.results ?? [];
      } catch {
        // retry
      }
    }
    return null;
  }

  async function collect(
    path: string,
    root: FileEvidence["root"],
    stat: { size: number; mtimeMs: number },
  ): Promise<Collected> {
    const row: FileEvidence = { path, root, size: stat.size, mtimeMs: stat.mtimeMs, readable: false };
    let identified = false;
    try {
      const meta = await parseFile(path);
      row.readable = true;
      row.durationMs = meta.format.duration ? Math.round(meta.format.duration * 1000) : undefined;
      row.codec = meta.format.codec;
      row.bitrate = meta.format.bitrate ? Math.round(meta.format.bitrate / 1000) : undefined;
      row.lossless = meta.format.lossless;
      const c = meta.common;
      if (c.title || c.artist) {
        row.tags = {
          title: c.title ?? "",
          artist: c.artist ?? "",
          album: c.album,
          albumArtist: c.albumartist,
          artists: c.artists,
          isrc: c.isrc,
        };
      }
    } catch {
      // unreadable: recorded as such
    }

    if (row.readable) {
      const fp = await fingerprints.fingerprintFile(path);
      if (fp) {
        row.fingerprint = fp.fingerprint;
        row.fingerprintDurationS = fp.duration;
        if (canLookup) {
          const results = await lookupWithRetry(fp);
          if (!results) return { row: null, identified: false };
          row.acoustid = results.map((r) => ({
            score: r.score,
            recordings: (r.recordings ?? []).map((rec) => ({
              id: rec.id,
              title: rec.title,
              artists: rec.artists?.map((a) => a.name),
            })),
          }));
          // Same selection as FingerprintService.verify: confident results, top 5 recordings.
          const recordings = results
            .filter((r) => r.score >= 0.7 && (r.recordings?.length ?? 0) > 0)
            .sort((a, b) => b.score - a.score)
            .flatMap((r) => r.recordings ?? [])
            .slice(0, 5);
          identified = recordings.length > 0;
          row.isrcs = {};
          for (const rec of recordings) {
            if (!(rec.id in opts.isrcCache)) opts.isrcCache[rec.id] = await fingerprints.fetchIsrcs(rec.id);
            row.isrcs[rec.id] = opts.isrcCache[rec.id];
          }
        }
      }
    }
    return { row, identified };
  }

  return { collect, canLookup };
}
