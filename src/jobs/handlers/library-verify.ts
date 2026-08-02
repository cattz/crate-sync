import { existsSync } from "node:fs";
import { eq, and, isNotNull, isNull, inArray } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import { DownloadService, verdictColumns } from "../../services/download-service.js";
import { parseSourceMeta } from "../../sources/registry.js";
import { FingerprintService, type FingerprintVerdict } from "../../services/fingerprint-service.js";
import { completeJob } from "../runner.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("library-verify");

export interface LibraryVerifyPayload {
  /** Restrict to a single playlist. */
  playlistId?: string;
  /**
   * Which done downloads to check:
   * - "unverified" (default): rows without a verdict yet
   * - "suspect": rows previously flagged suspect
   * - "all": every done download with a file
   */
  scope?: "unverified" | "suspect" | "all";
}

/**
 * Re-verify placed downloads against their track's current metadata (bg57).
 *
 * Writes fresh verify verdicts on the download rows and routes failures and
 * suspects into the review flow as pending spotify→soulseek matches
 * (method "placed"). NEVER touches files — deletion/replacement only happens
 * through the reviewed rejection flow.
 */
export async function handleLibraryVerify(job: Job, config: Config): Promise<void> {
  const payload: LibraryVerifyPayload = JSON.parse(job.payload ?? "{}");
  const scope = payload.scope ?? "unverified";
  const db = getDb();

  const conditions = [
    eq(schema.downloads.status, "done" as const),
    isNotNull(schema.downloads.filePath),
  ];
  if (payload.playlistId) {
    conditions.push(eq(schema.downloads.playlistId, payload.playlistId));
  }
  if (scope === "unverified") {
    conditions.push(isNull(schema.downloads.verifyStatus));
  } else if (scope === "suspect") {
    conditions.push(eq(schema.downloads.verifyStatus, "suspect" as const));
  }

  const rows = db
    .select()
    .from(schema.downloads)
    .where(and(...conditions))
    .all();

  if (rows.length === 0) {
    completeJob(job.id, { scanned: 0, passed: 0, suspect: 0, failed: 0, missing: 0 });
    return;
  }

  log.info(`Verifying ${rows.length} placed downloads`, { scope, playlistId: payload.playlistId });

  const downloadService = DownloadService.fromDb(
    db,
    config.soulseek,
    config.download,
    config.lexicon,
    config.matching,
  );

  // Independent audio evidence (bg57 pt3): when configured, fingerprints can
  // settle what string matching can't — confirmed upgrades to passed,
  // contradicted forces failed. Inconclusive/unavailable keep the string verdict.
  const fingerprinter = config.verification
    ? new FingerprintService(config.verification)
    : null;
  const useFingerprints = fingerprinter?.isConfigured ?? false;

  const trackIds = Array.from(new Set(rows.map((r) => r.trackId)));
  const tracks = db
    .select()
    .from(schema.tracks)
    .where(inArray(schema.tracks.id, trackIds))
    .all();
  const trackById = new Map(tracks.map((t) => [t.id, t]));

  let passed = 0;
  let suspect = 0;
  let failed = 0;
  let missing = 0;

  for (const dl of rows) {
    const track = trackById.get(dl.trackId);
    if (!track) continue;

    const filePath = dl.filePath!;
    if (!existsSync(filePath)) {
      // Broken file, not a bad match — record the verdict, leave repair to
      // the broken-tracks tooling. No review row.
      db.update(schema.downloads)
        .set({
          verifyStatus: "failed",
          verifyScore: null,
          verifyMethod: null,
          verifyDetail: JSON.stringify({ reason: "File missing on disk" }),
          verifiedAt: Date.now(),
        })
        .where(eq(schema.downloads.id, dl.id))
        .run();
      missing++;
      continue;
    }

    const meta = parseSourceMeta(dl);
    const slskdFile = {
      filename: String(meta.filename ?? filePath),
      username: String(meta.username ?? "unknown"),
      size: 0,
      code: "1",
    };

    const trackInfo = {
      title: track.title,
      artist: track.artist,
      album: track.album ?? undefined,
      durationMs: track.durationMs,
      isrc: track.isrc ?? undefined,
    };

    // recordRejection: false — a verify verdict is a review candidate, not
    // an enforcement decision. Rejection memory is written only when the
    // user rejects the file in review.
    let verdict = await downloadService.verifyDownload(
      filePath,
      trackInfo,
      dl.trackId,
      slskdFile as any,
      { recordRejection: false },
    );

    // Escalate non-clean verdicts to audio fingerprinting when available.
    // The outcome is kept for the review card's audio badge.
    let fpOutcome: FingerprintVerdict | null = null;
    if (verdict.status !== "passed" && useFingerprints && fingerprinter) {
      const fp = await fingerprinter.verify(filePath, trackInfo);
      fpOutcome = fp;
      if (fp.status === "confirmed") {
        verdict = {
          ...verdict,
          valid: true,
          status: "passed",
          method: "fingerprint",
          detail: {
            ...verdict.detail,
            reason: `Fingerprint confirmed via ${fp.via}${fp.recording ? ` (${fp.recording.artist} - ${fp.recording.title})` : ""}`,
          },
        };
      } else if (fp.status === "contradicted") {
        verdict = {
          ...verdict,
          valid: false,
          status: "failed",
          method: "fingerprint",
          detail: { ...verdict.detail, reason: fp.detail },
        };
      }
      // inconclusive / unavailable: keep the string verdict
    }

    db.update(schema.downloads)
      .set(verdictColumns(verdict))
      .where(eq(schema.downloads.id, dl.id))
      .run();

    if (verdict.status === "passed") {
      passed++;
      continue;
    }
    if (verdict.status === "suspect") suspect++;
    else failed++;

    // Route to review: pending spotify→soulseek match, presented file vs track.
    // "unavailable" outcomes (fpcalc missing, file unreadable) are not stored —
    // they say nothing about the audio; the badge would only mislead.
    const targetMeta = JSON.stringify({
      title: verdict.detail.winner?.title ?? verdict.detail.tags?.title ?? "",
      artist: verdict.detail.winner?.artist ?? verdict.detail.tags?.artist ?? "",
      album: verdict.detail.winner?.album ?? verdict.detail.tags?.album,
      durationMs: verdict.detail.winner?.durationMs,
      filePath,
      verifyStatus: verdict.status,
      verifyReason: verdict.detail.reason,
      fingerprint:
        fpOutcome && fpOutcome.status !== "unavailable"
          ? {
              status: fpOutcome.status,
              recording: fpOutcome.recording
                ? { artist: fpOutcome.recording.artist, title: fpOutcome.recording.title }
                : undefined,
              detail: fpOutcome.detail,
            }
          : undefined,
    });

    db.insert(schema.matches)
      .values({
        sourceType: "spotify",
        sourceId: dl.trackId,
        targetType: "soulseek",
        targetId: dl.id,
        score: verdict.score ?? 0,
        confidence: "review",
        method: "placed",
        status: "pending",
        targetMeta,
        breakdown: verdict.detail.breakdown ? JSON.stringify(verdict.detail.breakdown) : undefined,
        parkedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: [
          schema.matches.sourceType,
          schema.matches.sourceId,
          schema.matches.targetType,
          schema.matches.targetId,
        ],
        set: {
          score: verdict.score ?? 0,
          targetMeta,
          updatedAt: Date.now(),
        },
      })
      .run();
  }

  log.info(`Library verify complete`, { scanned: rows.length, passed, suspect, failed, missing });
  completeJob(job.id, { scanned: rows.length, passed, suspect, failed, missing });
}
