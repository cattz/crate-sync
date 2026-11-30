/**
 * Version of a recording read from its title (9vp2): remix / extended / radio
 * edit / live… Normalisation strips these descriptors so "Jazzmin (Extended
 * Mix)" and "Jazzmin" score as the same title — right for identity, wrong for
 * a DJ, who wants the cut the playlist asks for. `versionFactor` compares the
 * two versions and scales the match score instead.
 *
 * Port of research/match-bench/djparse.py (tq7s bench: filename-only AP
 * 0.711 → 0.900 with identity unchanged).
 */

export type VersionKind =
  | ""
  | "karaoke"
  | "remix"
  | "dub"
  | "extended"
  | "radio"
  | "live"
  | "acoustic"
  | "instrumental"
  | "acapella"
  | "demo"
  | "slowed"
  | "mix";

export interface TitleVersion {
  kind: VersionKind;
  /** Folded remixer / mixer name ("soulwax"), "" when none. */
  remixer: string;
}

/** ASCII-fold, lowercase, punctuation to spaces. */
function fold(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`´]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Same recording as the plain title.
const NEUTRAL =
  /\b(original( mix| version)?|album version|single version|(\d{4} )?(digital(ly)? )?remaster(ed)?( version)?( \d{4})?|mono|stereo|explicit|clean|dirty|bonus( track)?|from .+|deluxe( edition)?|official( audio| video)?|(19|20)\d\d)\b/i;

// First hit wins; remixer is the text before the keyword.
const KINDS: [VersionKind, RegExp][] = [
  ["karaoke", /\b(karaoke|in the style of|tribute|made famous|cover version)\b/i],
  ["remix", /\b(remix|rmx|re-?mix|bootleg|re-?work|refix|flip|vip|re-?edit|edit by)\b/i],
  ["dub", /\bdub\b/i],
  // A bare "12"/"7" is a number ("7 Days, 7 Weeks"); the format needs " or inch/version/mix.
  ["extended", /\b(extended|club mix|long version|full length)\b|\b12("|''|in\b|\s?(inch|version|mix)\b)/i],
  ["radio", /\b(radio( edit| mix| version)?|short (edit|version)|single edit|edit)\b|\b7("|''|in\b|\s?(inch|version|mix)\b)/i],
  ["live", /\b(live|in concert|unplugged|session)\b/i],
  ["acoustic", /\b(acoustic|stripped)\b/i],
  ["instrumental", /\b(instrumental|inst\.?)\b/i],
  ["acapella", /\b(a ?cap+el+a)\b/i],
  ["demo", /\b(demo|outtake|alternate( take| version)?|take \d+)\b/i],
  ["slowed", /\b(slowed|sped up|nightcore|reverb|8d)\b/i],
  ["mix", /\b(mix|version)\b/i],
];

const REMIXER_KINDS = new Set<VersionKind>(["remix", "dub", "extended", "mix"]);

const FEAT = /[[(]?\s*\b(feat\.?|ft\.?|featuring|with)\s+([^)\]]+)[)\]]?/gi;
const BRACKETS = /[[({]([^\])}]*)[\])}]/g;
// The suffix may hold an unspaced hyphen ("Radio-Edit"), never a spaced dash.
const DASH_SUFFIX = /\s+[-–—]\s+((?:(?!\s[-–—]\s).)+)$/;
// DJ-pool / filename junk after the title: BPM, Camelot key, site, clean/dirty
const JUNK_TAIL =
  /(\s+\d{2,3}(\s*bpm)?|\s+\d{1,2}[ab]|\s*-?\s*www\.\S+|\s+-\s*$|\s+(clean|dirty|explicit|quick hit))+$/i;
// Unbracketed trailing phrases in filenames ("Playtime Club Mix")
const INLINE_TAIL =
  /\s+(original mix|extended mix|extended version|club mix|radio edit|radio mix|radio version|short version|short edit|single edit|dub mix|instrumental|acapella|a cappella|remix|rmx|edit|mix)$/i;
const NUMBER_ONLY = /^[\d\s.-]*$/;

function classify(desc: string): TitleVersion {
  const d = desc.trim();
  for (const [kind, rx] of KINDS) {
    const m = rx.exec(d);
    if (!m) continue;
    let remixer = "";
    if (REMIXER_KINDS.has(kind)) {
      remixer = fold(d.slice(0, m.index).replace(/['’]s\s*$/, "").replace(/^[\s-]+|[\s-]+$/g, ""));
    }
    if (kind === "mix" && /^(original|album|single)$/.test(remixer || "x")) return { kind: "", remixer: "" };
    return { kind, remixer };
  }
  return { kind: "", remixer: "" };
}

function isDescriptor(desc: string): boolean {
  return NEUTRAL.test(desc) || classify(desc).kind !== "";
}

/** Version named in a title (Spotify "Title - X Remix" or a filename "Title (Extended Mix) 128"). */
export function parseVersion(title: string): TitleVersion {
  let t = (title ?? "").replace(/_/g, " ").trim();
  t = t.replace(/^\d{1,3}\s*[-._]+\s*/, "").replace(JUNK_TAIL, "").trim();
  t = t.replace(FEAT, " ");

  const descriptors: string[] = [];
  for (const m of t.matchAll(BRACKETS)) {
    if (m[1].trim()) descriptors.push(m[1].trim());
  }
  t = t.replace(BRACKETS, " ").replace(/\s+/g, " ").trim().replace(JUNK_TAIL, "").trim();

  // "Title - Extended Mix - 2010 Remaster": peel dash suffixes, never down to a track number
  for (let m = DASH_SUFFIX.exec(t); m && isDescriptor(m[1]); m = DASH_SUFFIX.exec(t)) {
    const head = t.slice(0, m.index);
    if (NUMBER_ONLY.test(head)) break;
    descriptors.push(m[1].trim());
    t = head;
  }
  for (let m = INLINE_TAIL.exec(t); m; m = INLINE_TAIL.exec(t)) {
    const head = t.slice(0, m.index);
    if (head.trim().length < t.length / 3 || NUMBER_ONLY.test(head)) break;
    descriptors.push(m[1]);
    t = head;
  }

  let version: TitleVersion = { kind: "", remixer: "" };
  for (const d of descriptors) {
    const c = classify(d);
    if (c.kind && (!version.kind || version.kind === "mix")) {
      version = { kind: c.kind, remixer: c.remixer || version.remixer };
    }
  }
  return version;
}

/**
 * 1.0 when two titles name the same version, lower when they name different
 * recordings: a remix for the original (0.55) costs more than an extended
 * cut for the plain one (0.85).
 */
export function versionFactor(expected: TitleVersion, candidate: TitleVersion): number {
  const a = expected.kind;
  const b = candidate.kind;
  // A karaoke/tribute playlist entry may resolve to the original (bg85 keeps
  // that path open on purpose); the reverse is already skipped by isSoundalike.
  if (a === "karaoke") return 1.0;
  if (b === "karaoke") return 0.2;
  if (a === b) {
    if ((a === "remix" || a === "dub") && expected.remixer && candidate.remixer) {
      const same =
        candidate.remixer.includes(expected.remixer) || expected.remixer.includes(candidate.remixer);
      return same ? 1.0 : 0.55;
    }
    return 1.0;
  }
  const pair = new Set([a, b]);
  if (pair.has("mix") && (pair.has("") || pair.has("extended"))) return 0.95;
  if (pair.has("remix") || pair.has("dub")) return 0.55;
  if ([a, b].every((k) => k === "" || k === "radio" || k === "extended")) return 0.85;
  return 0.65; // live / acoustic / instrumental / demo vs studio
}
