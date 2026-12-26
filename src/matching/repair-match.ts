/**
 * Matching for playlist repair: local-file entry → Spotify catalog track.
 *
 * Stricter than the scored matcher because a match here is added to a playlist
 * without anyone looking at it: title AND artist must agree, for the same
 * version, at about the same length. Anything plausible but not certain is
 * "review", never silently accepted.
 */
import type { TrackInfo } from "../types/common.js";
import type { SpotifyTrack } from "../types/spotify.js";
import { editSimilarity } from "./fuzzy.js";
import {
  artistTokens,
  normalizeBase,
  normalizeTitle,
  stripRemixSuffix,
  stripVersionDescriptors,
} from "./normalize.js";
import {
  artistInTitleInterpretations,
  isPlaceholderArtist,
  isSoundalike,
  placeholderInterpretations,
} from "./tag-candidates.js";
import { stripTrackNumber } from "./filename-candidates.js";
import { parseVersion, versionFactor } from "./version.js";

/** Largest length difference accepted without review. */
export const REPAIR_MAX_DURATION_DIFF_MS = 10_000;
/** Same title under another artist name (a renamed artist) is only worth showing this close. */
const RENAMED_ARTIST_MAX_DIFF_MS = 2_000;
const TITLE_REVIEW_SIMILARITY = 0.85;

export interface RepairCandidate {
  verdict: "match" | "review";
  track: SpotifyTrack;
  /** Why it needs review; empty for a match. */
  reasons: string[];
  /** Candidate minus original; null when the original has no length. */
  durationDiffMs: number | null;
}

/** Ripper names: "01-goldfrapp-ooh_la_la-uf". */
const SCENE_NAME_RE = /^\d{1,3}-([^\s-]+)-([^\s-]+)-[a-z0-9]{2,5}$/i;

function tidy(s: string): string {
  let t = s
    .replace(/[´`’‘]/g, "'")
    .replace(/__+/g, " - ")
    .replace(/_/g, " ")
    .replace(/\.(mp3|flac|wav|m4a|aiff?|ogg|wma)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  // Tags cut at 30 characters lose the closing bracket
  if ((t.match(/\(/g)?.length ?? 0) > (t.match(/\)/g)?.length ?? 0)) t += ")";
  return t;
}

/** Readings of a local tag, most likely first. Empty when no artist can be found. */
export function repairReadings(track: TrackInfo): TrackInfo[] {
  const readings: TrackInfo[] = [];
  const scene = SCENE_NAME_RE.exec(track.title.trim());
  if (scene) readings.push({ ...track, artist: tidy(scene[1]), title: tidy(scene[2]) });

  const plain = { ...track, artist: tidy(track.artist), title: stripTrackNumber(tidy(track.title)) };
  const fromTitle = [...placeholderInterpretations(plain), ...artistInTitleInterpretations(plain)];
  const own = new Set(artistTokens(plain.artist));
  const repeated = fromTitle.filter((r) => artistTokens(r.artist).some((t) => own.has(t)));

  readings.push(...repeated);
  if (plain.artist && !isPlaceholderArtist(plain.artist)) readings.push(plain);
  readings.push(...fromTitle.filter((r) => !repeated.includes(r)));

  const seen = new Set<string>();
  return readings.filter((r) => {
    const key = `${normalizeBase(r.artist)}|${normalizeBase(r.title)}`;
    if (!normalizeBase(r.artist) || !normalizeBase(r.title) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Catalog search text: first credited artist plus the title without guests. */
export function repairQuery(reading: TrackInfo): string {
  const artist = reading.artist.split(/\s+(?:feat|ft|featuring)\b\.?|\s*[,;/]\s*/i)[0].trim() || reading.artist;
  const title = reading.title
    .replace(/[([]\s*(?:feat|ft|featuring)\b[^)\]]*[)\]]/gi, " ")
    .replace(/[()[\]]/g, " ")
    .replace(/\s-\s/g, " ");
  return `${artist} ${title}`.replace(/\s+/g, " ").trim();
}

const norm = (s: string) => normalizeBase(tidy(s).replace(/&/g, " and "));
const fullTitle = (s: string) => norm(stripVersionDescriptors(tidy(s)));
const bareTitle = (s: string) => norm(normalizeTitle(stripRemixSuffix(tidy(s))));
/** Equal apart from spacing: "Go-Go" normalizes to "gogo", "Go Go" to "go go". */
const equalText = (a: string, b: string) => a !== "" && a.replace(/ /g, "") === b.replace(/ /g, "");
const hasPhrase = (long: string, short: string) => short.length >= 4 && ` ${long} `.includes(` ${short} `);

function judge(reading: TrackInfo, candidate: SpotifyTrack): RepairCandidate | null {
  const [fullA, fullB] = [fullTitle(reading.title), fullTitle(candidate.title)];
  const [bareA, bareB] = [bareTitle(reading.title), bareTitle(candidate.title)];
  // Titles in other scripts normalize to nothing: never treat that as equal
  const sameTitle = equalText(fullA, fullB) || equalText(bareA, bareB);
  const closeTitle =
    sameTitle ||
    (bareA !== "" && bareB !== "" &&
      (hasPhrase(bareA, bareB) || hasPhrase(bareB, bareA) ||
        editSimilarity(bareA, bareB) >= TITLE_REVIEW_SIMILARITY));
  if (!closeTitle) return null;

  const wanted = new Set(artistTokens(reading.artist));
  const sameArtist = artistTokens(candidate.artist).some((t) => wanted.has(t));
  const durationDiffMs = reading.durationMs ? candidate.durationMs - reading.durationMs : null;

  const reasons: string[] = [];
  if (!sameArtist) {
    if (!sameTitle || durationDiffMs === null || Math.abs(durationDiffMs) > RENAMED_ARTIST_MAX_DIFF_MS) return null;
    reasons.push("different artist");
  }
  if (!sameTitle) reasons.push("title differs");

  const [vA, vB] = [parseVersion(tidy(reading.title)), parseVersion(tidy(candidate.title))];
  const oneRemixerUnknown = vA.kind === "remix" && vB.kind === "remix" && !vA.remixer !== !vB.remixer;
  if (versionFactor(vA, vB) < 0.95 || oneRemixerUnknown) reasons.push("different version");

  if (durationDiffMs === null) reasons.push("length unknown");
  else if (Math.abs(durationDiffMs) > REPAIR_MAX_DURATION_DIFF_MS) reasons.push("length differs");

  return { verdict: reasons.length ? "review" : "match", track: candidate, reasons, durationDiffMs };
}

/** Best candidate for one reading, or null when nothing is plausible. */
export function pickRepairCandidate(reading: TrackInfo, candidates: SpotifyTrack[]): RepairCandidate | null {
  const wantsSoundalike = isSoundalike(reading);
  const judged = candidates
    .filter((c) => !c.isLocal && c.uri.startsWith("spotify:track:"))
    .filter((c) => wantsSoundalike || !isSoundalike(c))
    .map((c) => judge(reading, c))
    .filter((c): c is RepairCandidate => c !== null);
  return judged.sort(compareRepairCandidates)[0] ?? null;
}

export function compareRepairCandidates(a: RepairCandidate, b: RepairCandidate): number {
  return a.reasons.length - b.reasons.length ||
    Math.abs(a.durationDiffMs ?? Infinity) - Math.abs(b.durationDiffMs ?? Infinity) || 0;
}
