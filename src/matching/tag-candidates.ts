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
  /^\s*(various(\s+artists?)?|va|v\.?\/?a\.?|\(?unknown(\s+artist)?\)?|no artist|n\/a|compilation|int.?.?rprete desconocido|nuevo int.?.?rprete(\s*\(\d+\))?|artista desconocido)\s*$/i;

/** Compilation/placeholder artist tag: names no real, single artist. */
export function isPlaceholderArtist(artist: string): boolean {
  return PLACEHOLDER_ARTIST_RE.test(artist);
}

const AUDIO_EXT_RE = /\.(mp3|flac|wav|m4a|aiff?|ogg|wma)$/i;
// Download-site / ripper suffixes glued to old tags: "Such A Fool-easymp3s", "Lounger-Uf"
const JUNK_SUFFIX_RE = /[-_ ]+(easymp3s|uf)$/i;

function cleanTitleField(title: string): string {
  return title.replace(AUDIO_EXT_RE, "").trim().replace(JUNK_SUFFIX_RE, "").trim();
}

/** "A - B", "A -B", "A- B": a dash with whitespace on at least one side. */
const DASH_SPLIT_RE = /\s+-\s*|\s*-\s+/;

function splitArtistTitle(title: string): [string, string] | null {
  const parts = stripTrackNumber(cleanTitleField(title))
    .split(DASH_SPLIT_RE)
    .map((p) => p.trim())
    .filter((p) => p && !/^\d{1,3}$/.test(p));
  if (parts.length < 2) return null;
  return [parts[0], stripTrackNumber(parts.slice(1).join(" - "))];
}

export function placeholderInterpretations(track: TrackInfo): TrackInfo[] {
  const artist = (track.artist ?? "").trim();
  if (artist && !isPlaceholderArtist(artist)) return [];
  const split = splitArtistTitle(track.title);
  return split ? [{ ...track, artist: split[0], title: split[1] }] : [];
}

/**
 * bg89: a REAL artist field that is not the performer — a playlist or compiler
 * name ("JMFH", "David Holmes", "NOW 1995") — or that repeats inside the title
 * ("Depeche Mode | Depeche Mode - 69 - Just Can't", "El Hombre Burbuja |
 * El Hombre Burbuja-kill the mos"). Read "Artist - Title" out of the title.
 * FuzzyMatchStrategy only keeps this reading when its ARTIST sub-score is
 * strong (ARTIST_IN_TITLE_MIN_ARTIST): the title must name the right artist.
 */
export const ARTIST_IN_TITLE_MIN_ARTIST = 0.85;

export function artistInTitleInterpretations(track: TrackInfo): TrackInfo[] {
  const artist = (track.artist ?? "").trim();
  if (!artist || isPlaceholderArtist(artist)) return []; // bg82 covers those
  const out: TrackInfo[] = [];
  const split = splitArtistTitle(track.title);
  if (split) out.push({ ...track, artist: split[0], title: split[1] });
  // Glued dash right after the repeated artist: "El Hombre Burbuja-kill the mos"
  const t = cleanTitleField(track.title);
  const glued = t.length > artist.length + 1 && t.slice(0, artist.length).toLowerCase() === artist.toLowerCase() &&
    t[artist.length] === "-";
  if (glued) out.push({ ...track, artist, title: t.slice(artist.length + 1).trim() });
  const cleaned = cleanTitleField(track.title);
  if (!out.length && cleaned !== track.title.trim()) out.push({ ...track, title: cleaned });
  return out;
}

/**
 * ID3v1 tags cap the title at 30 bytes, so old files carry "rockit m" for
 * "Rockit Miss USA". When the RAW tag title is 29–30 chars and the reading's
 * title is a prefix (≥ 4 chars) of the source title, return the source title:
 * the matcher then decides on the artist. bg89.
 */
export function untruncatedTitle(rawTitle: string, readTitle: string, sourceTitle: string): string | null {
  const len = rawTitle.length;
  if (len < 29 || len > 30) return null;
  const read = normalizeBase(readTitle);
  const full = normalizeBase(sourceTitle);
  if (read.length < 4 || read.length >= full.length || !full.startsWith(read)) return null;
  return sourceTitle;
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
