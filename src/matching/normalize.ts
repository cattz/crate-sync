/**
 * Normalization utilities for track matching.
 * Ported from sldl-python's matcher_service.py with JS Unicode support.
 */

export const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "and",
  "in",
  "on",
  "at",
  "to",
  "for",
  "is",
  "it",
]);

const REMIX_KEYWORDS = new Set([
  "remix",
  "edit",
  "mix",
  "version",
  "dub",
  "rework",
  "remaster",
  "remastered",
  "bootleg",
  "instrumental",
  "acoustic",
  "live",
  "radio",
  "extended",
  "vip",
]);

/** Strip diacritics: decompose to NFKD, remove combining marks, recompose. */
export function normalizeUnicode(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .normalize("NFC");
}

/** Lowercase, strip diacritics, remove non-word chars, collapse whitespace. */
export function normalizeBase(s: string): string {
  return normalizeUnicode(s)
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Like normalizeBase but also strips leading "the ", normalizes "&" to "and",
 *  and collapses single-char sequences (e.g. "A C D C" → "acdc", "E T A" → "eta"). */
export function normalizeArtist(s: string): string {
  return applyArtistAliases(normalizeArtistRaw(s));
}

function normalizeArtistRaw(s: string): string {
  let result = s.replace(/\s*&\s*/g, " and ");
  result = normalizeBase(result);
  result = result.replace(/^the\s+/, "");
  // Collapse sequences of single characters separated by spaces: "a c d c" → "acdc"
  result = result.replace(/\b(\w) (?=\w\b)/g, "$1");
  return result;
}

// ---------------------------------------------------------------------------
// Artist aliases (bg84): renames and abbreviations ("OMD" → "Orchestral
// Manoeuvres In The Dark", "Santogold" → "Santigold"). Rows live in the
// artist_aliases table; getDb() loads them here, so every matcher instance
// sees them without plumbing. Applied inside normalizeArtist as a whole-word
// rewrite of the normalized string, so collab credits ("CSS, Foo") work too.
// ---------------------------------------------------------------------------
export interface ArtistAlias {
  alias: string;
  canonical: string;
}

let aliasMap = new Map<string, string>();
let aliasRe: RegExp | null = null;

/** Replace the active alias table (empty array clears it). */
export function setArtistAliases(aliases: ArtistAlias[]): void {
  aliasMap = new Map();
  for (const { alias, canonical } of aliases) {
    const k = normalizeArtistRaw(alias);
    const v = normalizeArtistRaw(canonical);
    if (k && v && k !== v) aliasMap.set(k, v);
  }
  const keys = [...aliasMap.keys()].sort((a, b) => b.length - a.length);
  aliasRe = keys.length
    ? new RegExp(`(?<![a-z0-9_])(${keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![a-z0-9_])`, "g")
    : null;
}

export function getArtistAliases(): ArtistAlias[] {
  return [...aliasMap].map(([alias, canonical]) => ({ alias, canonical }));
}

function applyArtistAliases(normalized: string): string {
  if (!aliasRe || !normalized) return normalized;
  const exact = aliasMap.get(normalized);
  if (exact) return exact;
  return normalized.replace(aliasRe, (m) => aliasMap.get(m) ?? m);
}

// Multi-artist separators (bg56, ported from Lexicon — docs/lexicon-matching.md).
// " X " is intentionally case-sensitive so "X Ambassadors" is never split.
const ARTIST_SEPARATORS =
  /\s+and\s+|\s*&\s*|\s+feat\.?\s+|\s+featuring\s+|\s+ft\.?\s+|\s+vs\.?\s+|\s*,\s*|\s*\/\s*/i;

/**
 * Split an artist credit into individual normalized artist tokens, sorted
 * alphabetically (bg56). "Artist A, Artist B & Artist C feat. D" and any
 * reordering of it produce the same token set, so multi-artist credits can
 * be matched on ANY shared artist instead of blob similarity.
 */
export function artistTokens(s: string): string[] {
  if (!s) return [];

  // Split case-insensitive separators plus case-sensitive " X " (collab).
  const parts = s
    .split(/ X /)
    .flatMap((part) => part.split(new RegExp(ARTIST_SEPARATORS, "gi")));

  const tokens = new Set<string>();
  for (const part of parts) {
    if (!part) continue;
    // Drop DJ/MC honorifics per token ("DJ Snake" ~ "Snake"), like Lexicon.
    const bare = part.trim().replace(/^(dj|mc)\s+/i, "");
    const normalized = normalizeArtist(bare);
    if (normalized) tokens.add(normalized);
  }
  return Array.from(tokens).sort();
}

/** Remove stopwords from a word set (for Jaccard similarity only). */
export function removeStopwords(words: Set<string>): Set<string> {
  const filtered = new Set<string>();
  for (const w of words) {
    if (!STOPWORDS.has(w)) filtered.add(w);
  }
  return filtered.size > 0 ? filtered : words; // keep original if all words are stopwords
}

/**
 * Strip remix/edit/version suffixes from a title.
 * Handles both "Title - Remix Info" and "Title (Remix Info)" patterns.
 */
export function stripRemixSuffix(title: string): string {
  // Try " - suffix" pattern
  const dashIdx = title.lastIndexOf(" - ");
  if (dashIdx > 0) {
    const suffix = title.slice(dashIdx + 3).toLowerCase();
    if (hasRemixKeyword(suffix)) {
      return title.slice(0, dashIdx).trim();
    }
  }

  // Try "(suffix)" pattern — remove last parenthesized group if it contains remix keywords
  const parenMatch = title.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (parenMatch) {
    const suffix = parenMatch[2].toLowerCase();
    if (hasRemixKeyword(suffix)) {
      return parenMatch[1].trim();
    }
  }

  return title;
}

function hasRemixKeyword(s: string): boolean {
  const words = s.split(/\s+/);
  return words.some((w) => REMIX_KEYWORDS.has(w.replace(/[^\w]/g, "")));
}

// Phrase-level version descriptors (bg56, ported from Lexicon's blacklist —
// docs/lexicon-matching.md §2 — plus our own additions). Deleted ANYWHERE in
// the title by stripVersionDescriptors, not just in trailing suffix position.
// Multi-word phrases must precede their single-word tails ("club mix" before
// "mix" is unnecessary since deletion is word-bounded per phrase, but keeps
// intent readable).
const VERSION_DESCRIPTOR_PHRASES = [
  "extended version", "vocal version", "original version", "single version",
  "long version", "short version", "album version", "radio version",
  "extended mix", "original mix", "intro mix", "radio mix", "club mix",
  "dance mix", "mixed cut", "club edit", "radio edit", "short edit",
  "clean short edit", "dirty short edit", "dirty edit", "clean edit",
  "ck quantized edit", "intro remix", "video remix", "remix", "rmx",
  "bootleg", "acapella", "instrumental", "remastered", "remaster",
  "quick hit clean", "quick hit", "quickhit", "super clean", "extra clean",
  "dirty intro", "intro dirty", "clean intro", "intro clean",
  "dirty extended", "clean extended", "dj intro", "dj outro", "hype intro",
  "loop outro", "ck cut", "ck intro", "ck fix", "redrum", "redub",
  "ultimix", "x-mix", "xmix", "xtendz", "xtendamix", "smashvids",
  "official music video", "official hd video", "official video",
  "official audio", "music video", "lyric video", "lyrics video",
] as const;

const VERSION_DESCRIPTOR_RE = new RegExp(
  `\\b(?:${VERSION_DESCRIPTOR_PHRASES.map((p) => p.replace(/[-]/g, "\\-")).join("|")})\\b`,
  "gi",
);

// Trailing "- 2011 Remaster" / "- Remastered 2011" / "- Remaster"
const TRAILING_REMASTER_RE = /\s*-\s*(\d{4}\s+)?remaster(ed)?(\s+\d{4})?\s*$/i;
// Trailing "- Deluxe Edition", "- 25th Anniversary Edition", "- Collector's Edition"…
const TRAILING_EDITION_RE =
  /\s*-\s*((\d{4}\s+)?remaster(ed)?(\s+\d{4})?\s+)?((\d+(st|nd|rd|th)\s+)?(deluxe|anniversary|special|collector'?s?|limited|expanded|platinum|gold|super|ultimate)\s+)+edition\s*$/i;

/**
 * Delete version-descriptor phrases anywhere in a title (bg56). Unifies
 * bracket styles first so "[Radio Edit]" and "{Clean}" behave like parens,
 * then removes trailing remaster/edition suffixes and the phrase blacklist.
 * Falls back to the original title if everything was stripped.
 */
export function stripVersionDescriptors(title: string): string {
  let result = title;

  // Unify brackets so downstream paren handling sees one style
  result = result.replace(/[[{<]/g, "(").replace(/[\]}>]/g, ")");

  result = result.replace(TRAILING_EDITION_RE, "");
  result = result.replace(TRAILING_REMASTER_RE, "");
  result = result.replace(VERSION_DESCRIPTOR_RE, " ");

  // Drop now-empty parens and dangling separators left by deletions
  result = result
    .replace(/\(\s*[-–—]?\s*\)/g, " ")
    .replace(/\s*-\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return result || title;
}

// Camelot key notation: 1A-12B, or standard keys like Am, Cm, etc.
const KEY_BPM_PATTERN = /\b(?:[0-9]{1,2}[ABab]\s+\d{2,3}|\d{2,3}\s+[0-9]{1,2}[ABab]|[A-G][b#]?m?\s+\d{2,3})\s*$/;

// DJ suffix keywords that appear in parentheses/brackets
const DJ_SUFFIX_KEYWORDS = new Set([
  "clean", "dirty", "intro", "outro", "short", "long",
  "quick", "transition", "qh", "tmu",
  ...REMIX_KEYWORDS,
]);

/**
 * Normalize a title for matching: strip all parenthetical/bracket content,
 * trailing key/BPM patterns, and "feat."/"ft." credits.
 */
export function normalizeTitle(title: string): string {
  let result = title;

  // Strip all parenthetical and bracket groups
  result = result.replace(/\s*[\(\[][^\)\]]*[\)\]]\s*/g, " ");

  // Strip trailing key/BPM patterns (e.g. "4A 107", "Am 128")
  result = result.replace(KEY_BPM_PATTERN, "");

  // Strip feat./ft. credits
  result = result.replace(/\s*(feat\.?|ft\.?)\s+.*/i, "");

  // Collapse whitespace and trim
  result = result.replace(/\s+/g, " ").trim();

  return result || title; // fallback to original if everything was stripped
}
