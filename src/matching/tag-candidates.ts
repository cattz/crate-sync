/**
 * Alternative readings of a messy tag (bg82).
 *
 * Legacy library tags often carry no usable artist — a compilation
 * placeholder ("Various", "VA", "(Unknown)", "Intérprete desconocido") or
 * nothing at all — while the real "Artist - Title" (often with a track number
 * or file extension) sits in the title field:
 *
 *   Various | 06 - Wham - Wake Me Up Before You Go Go.mp3
 *   (Unknown) | Nirvana - 04 - Rape me
 *   "" | shampoo - trouble
 *
 * `placeholderInterpretations` returns the parsed readings (never the
 * original); FuzzyMatchStrategy scores them alongside the tag as-is and keeps
 * the best, so a genuine title containing " - " still wins on its own merit.
 */
import type { TrackInfo } from "../types/common.js";
import { stripTrackNumber } from "./filename-candidates.js";
import { normalizeBase, STOPWORDS } from "./normalize.js";

const PLACEHOLDER_ARTIST_RE =
  /^\s*(various(\s+artists?)?|va|v\.?\/?a\.?|\(?unknown(\s+artist)?\)?|no artist|n\/a|compilation|int[ée]rprete desconocido|nuevo int[ée]rprete(\s*\(\d+\))?|artista desconocido)\s*$/i;

/** Compilation/placeholder artist tag: names no real, single artist. */
export function isPlaceholderArtist(artist: string): boolean {
  return PLACEHOLDER_ARTIST_RE.test(artist);
}

const AUDIO_EXT_RE = /\.(mp3|flac|wav|m4a|aiff?|ogg|wma)$/i;

export function placeholderInterpretations(track: TrackInfo): TrackInfo[] {
  const artist = (track.artist ?? "").trim();
  if (artist && !isPlaceholderArtist(artist)) return [];

  const title = stripTrackNumber(track.title.replace(AUDIO_EXT_RE, "").trim());
  // "Artist - 04 - Title" / "06 - Artist - Title": drop bare track-number parts
  const parts = title
    .split(/\s+-\s+/)
    .map((p) => p.trim())
    .filter((p) => p && !/^\d{1,3}$/.test(p));
  if (parts.length < 2) return [];

  return [{ ...track, artist: parts[0], title: stripTrackNumber(parts.slice(1).join(" - ")) }];
}

/**
 * Soundalike / karaoke / tribute markers (bg85). Catalog search returns these
 * for any famous song ("Bittersweet Symphony (Originally Performed by The
 * Verve)", "Ameritz - Karaoke"); they score high on title and often on artist
 * ("… In The Style Of Scissor Sisters"), yet are never the recording wanted.
 */
const SOUNDALIKE_RE =
  /\bkaraoke\b|\bin the style of\b|\boriginally performed\b|\bmade famous\b|\btribute (band|to)\b|\bsound-?alike\b|\b\d0'?s all[- ]stars\b|\bavid all stars\b/i;

export function isSoundalike(track: TrackInfo): boolean {
  return SOUNDALIKE_RE.test(`${track.artist ?? ""} | ${track.title ?? ""} | ${track.album ?? ""}`);
}

function contentWords(s: string): Set<string> {
  return new Set(normalizeBase(s).split(" ").filter((w) => w.length > 1 && !STOPWORDS.has(w)));
}

function overlaps(a: Set<string>, b: Set<string>): boolean {
  for (const w of a) if (b.has(w)) return true;
  return false;
}

/** Sub-scores a swapped reading must reach on BOTH sides to count (bg83). */
export const SWAP_MIN_SUBSCORE = 0.85;

/**
 * Artist/title swapped reading of a badly tagged candidate (bg83):
 * `Charmless man | Blur` for Blur's "Charmless Man". Only offered when the
 * candidate's artist shares a word with the source title AND its title shares
 * a word with the source artist — a cheap pre-filter, so the extra scoring
 * runs on a handful of candidates, not the whole library.
 */
export function swappedInterpretation(source: TrackInfo, candidate: TrackInfo): TrackInfo | null {
  const artist = (candidate.artist ?? "").trim();
  const title = (candidate.title ?? "").trim();
  if (!artist || !title || isPlaceholderArtist(artist)) return null;
  if (!overlaps(contentWords(artist), contentWords(source.title))) return null;
  if (!overlaps(contentWords(title), contentWords(source.artist ?? ""))) return null;
  return { ...candidate, artist: title, title: artist };
}
