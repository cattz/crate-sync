/**
 * Soulseek remote-path → candidate TrackInfos. This is the search-time view
 * of a file (before any audio tags exist): what `DownloadService.rankResults`
 * scores, and what the eval harness replays for `soulseek`-context labels.
 */
import { extname, basename } from "node:path";
import type { TrackInfo, MatchResult } from "../types/common.js";
import type { MatchStrategy } from "./types.js";
import { normalizeArtist, artistTokens } from "./normalize.js";

/**
 * Split a Soulseek remote path into segments. Remote paths use backslashes
 * (Windows-style) regardless of our platform and carry an optional @@share
 * prefix: "@@user\Music\Artist\Album\01 - Title.flac".
 */
function splitRemotePath(filename: string): string[] {
  return filename
    .replace(/^@@[^\\/]+[\\/]/, "")
    .split(/[\\/]+/)
    .filter(Boolean);
}

/**
 * Strip a leading track number from a filename base.
 * Punctuated separators are unambiguous ("01 - Foo", "01. Foo", "2-Foo").
 * Digits followed by whitespace only are stripped just when they carry a
 * leading zero ("01 One More Time"), so numeric artists survive
 * ("50 Cent - In Da Club", "2 Chainz").
 */
export function stripTrackNumber(base: string): string {
  const punctuated = base.replace(/^\d{1,3}\s*[-._]+\s*/, "").trim();
  if (punctuated && punctuated !== base) return punctuated;
  const leadingZero = base.replace(/^0\d{1,2}\s+/, "").trim();
  if (leadingZero && leadingZero !== base) return leadingZero;
  return base;
}

/**
 * Build candidate TrackInfos for a Soulseek file from its FULL remote path.
 *
 * Popular music is overwhelmingly shared as album rips laid out as
 * "Artist/Album/01 Title.flac" with no artist in the filename itself, so
 * basename-only parsing rejects the best-seeded sources. We generate
 * candidates from the basename AND the parent directories and let the
 * matcher keep whichever scores best:
 *
 * - "Artist - Title" split of the basename (number-stripped and raw, so
 *   both "01 - Artist - Title" and "50 Cent - In Da Club" parse correctly)
 * - artist = grandparent dir, album = parent dir ("Artist/Album/01 Title")
 * - artist/album from a parent dir named "Artist - Album"
 * - artist = parent dir ("Artist/01 Title")
 * - unknown-artist fallback (matcher scores it as uncertain, not a
 *   mismatch) — only when the basename itself has no artist part, so
 *   explicitly wrong-artist filenames still gate-reject
 */
export function trackInfoCandidatesFromFilename(filename: string): TrackInfo[] {
  const segments = splitRemotePath(filename);
  const last = segments[segments.length - 1] ?? filename;
  const base = basename(last, extname(last));

  const candidates: TrackInfo[] = [];
  const seen = new Set<string>();
  const push = (c: TrackInfo) => {
    const title = c.title.trim();
    if (!title) return;
    const normalized = { ...c, title, artist: c.artist.trim() };
    const key = `${normalized.artist}\u0000${title}\u0000${normalized.album ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(normalized);
  };

  const stripped = stripTrackNumber(base);
  const bases = stripped !== base ? [stripped, base] : [base];

  // Basename "Artist - Title" split — try both stripped and raw variants.
  // Only the STRIPPED variant decides whether the basename truly carries an
  // artist: in "01 - Test Title" the raw split would parse artist "01" (a
  // track number), which must not suppress the directory-based candidates.
  // The raw split is still pushed as an extra candidate so genuine numeric
  // artists ("113 - Tonton du Bled") can win on their own merit.
  const artistInBasename = stripped.indexOf(" - ") > 0;
  for (const b of bases) {
    const dashIdx = b.indexOf(" - ");
    if (dashIdx > 0) {
      push({ artist: b.slice(0, dashIdx), title: b.slice(dashIdx + 3) });
    }
  }

  if (!artistInBasename) {
    const parent = segments.length >= 2 ? segments[segments.length - 2] : undefined;
    const grandparent = segments.length >= 3 ? segments[segments.length - 3] : undefined;

    for (const b of bases) {
      if (grandparent && parent) {
        push({ artist: grandparent, album: parent, title: b });
      }
      if (parent) {
        const pDash = parent.indexOf(" - ");
        if (pDash > 0) {
          push({
            artist: parent.slice(0, pDash),
            album: parent.slice(pDash + 3),
            title: b,
          });
        }
        push({ artist: parent, title: b });
      }
      // Unknown-artist fallback: scored as uncertain by the matcher
      push({ artist: "", title: b });
    }
  }

  return candidates;
}

/**
 * Best-effort single TrackInfo from a filename (for logging/diagnostics).
 */
export function trackInfoFromFilename(filename: string): TrackInfo {
  return (
    trackInfoCandidatesFromFilename(filename)[0] ?? { title: filename, artist: "" }
  );
}

/** Normalize a remote path into a space-padded word string for token lookup. */
function normalizePathForEvidence(path: string): string {
  const spaced = path.replace(/^@@[^\\/]+[\\/]/, "").replace(/[\\/_.,;()[\]{}\-–—]+/g, " ");
  return ` ${normalizeArtist(spaced).replace(/\s+/g, " ").trim()} `;
}

/**
 * Whether the remote path mentions the expected artist anywhere (any
 * collaborator, whole-name match on word boundaries). An unknown expected
 * artist counts as evidence — there is nothing to contradict.
 */
export function pathHasArtistEvidence(path: string, expectedArtist: string): boolean {
  const tokens = artistTokens(expectedArtist);
  if (tokens.length === 0) return true;
  const haystack = normalizePathForEvidence(path);
  return tokens.some((t) => haystack.includes(` ${t.replace(/\s+/g, " ").trim()} `));
}

/**
 * Search-time ranking of one Soulseek file (bg79): score every path-derived
 * candidate, best first. An artist-UNKNOWN candidate ("01 - Title.flac" with
 * no usable artist in the basename or folders) only survives when the path
 * mentions the expected artist somewhere. Results of an "artist title" query
 * always do; results of the title-only fallback usually don't, and those are
 * same-titled songs by other artists.
 *
 * Shared by DownloadService.rankResults and the eval harness so the eval
 * replays exactly what production ranks.
 */
export function rankPathCandidates(
  matcher: MatchStrategy,
  expected: TrackInfo,
  path: string,
  durationMs?: number,
  options: { requireArtistEvidence?: boolean } = {},
): MatchResult[] {
  const candidates = trackInfoCandidatesFromFilename(path);
  if (durationMs != null) {
    for (const candidate of candidates) candidate.durationMs = durationMs;
  }
  // The switch exists for backtests only (replaying pre-bg79 behaviour).
  const evidence =
    options.requireArtistEvidence === false || pathHasArtistEvidence(path, expected.artist);
  return matcher
    .match(expected, candidates)
    .filter((m) => evidence || !m.breakdown?.artistUnknown)
    .sort((a, b) => b.score - a.score);
}
