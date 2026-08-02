import { existsSync } from "node:fs";
import type { Config } from "../config.js";
import type { TrackSource, SourceCandidate } from "./types.js";
import { LocalFilesystemSource } from "./local-source.js";
import { SoulseekSource } from "./soulseek-source.js";

export interface BuildSourcesOptions {
  /**
   * Include the SoulseekSource for "soulseek" priority entries. Off by
   * default so callers that still special-case Soulseek (legacy search
   * path) don't get a duplicate.
   */
  includeSoulseek?: boolean;
}

/**
 * Build an ordered list of TrackSources based on config priority.
 * Sources whose paths don't exist are silently skipped.
 */
export function buildSources(
  config: Config,
  options: BuildSourcesOptions = {},
): TrackSource[] {
  const sources: TrackSource[] = [];
  const priority = config.sources?.priority ?? ["soulseek"];

  for (const sourceId of priority) {
    if (sourceId === "soulseek") {
      if (options.includeSoulseek) {
        sources.push(
          new SoulseekSource({
            soulseek: config.soulseek,
            download: config.download,
            lexicon: config.lexicon,
            matching: config.matching,
          }),
        );
      }
      continue;
    }

    if (sourceId.startsWith("local:")) {
      const name = sourceId.slice(6);
      const localConfig = config.sources?.local?.[name];
      if (localConfig && existsSync(localConfig.path)) {
        sources.push(new LocalFilesystemSource({ ...localConfig, name }));
      }
    }
  }

  return sources;
}

/** Find a configured source by its ID (e.g. "soulseek", "local:lossless"). */
export function getSourceById(
  config: Config,
  sourceId: string,
): TrackSource | undefined {
  const found = buildSources(config, { includeSoulseek: true }).find(
    (s) => s.id === sourceId,
  );
  if (found) return found;

  // In-flight soulseek acquisitions must remain resolvable even if the user
  // later removes "soulseek" from the priority list.
  if (sourceId === "soulseek") {
    return new SoulseekSource({
      soulseek: config.soulseek,
      download: config.download,
      lexicon: config.lexicon,
      matching: config.matching,
    });
  }

  return undefined;
}

/** Parse a downloads row's source_meta JSON column (null/invalid → {}). */
export function parseSourceMeta(row: {
  sourceMeta?: string | null;
}): Record<string, unknown> {
  if (!row.sourceMeta) return {};
  try {
    const parsed = JSON.parse(row.sourceMeta);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Rebuild the SourceCandidate an in-flight downloads row was acquired from,
 * for checkAcquisition()/cancelAcquisition() calls. Returns null when the
 * row predates source tracking (no source_key).
 */
export function candidateFromDownloadRow(row: {
  sourceId?: string | null;
  sourceKey?: string | null;
  sourceMeta?: string | null;
}): SourceCandidate | null {
  if (!row.sourceKey) return null;
  const meta = parseSourceMeta(row);
  return {
    sourceId: row.sourceId ?? "soulseek",
    sourceKey: row.sourceKey,
    trackInfo: { title: String(meta.filename ?? row.sourceKey), artist: "" },
    meta,
  };
}
