/**
 * Decision table for the Lexicon tag tidy-up (bean bg74).
 *
 * Every existing tag id gets an explicit action; audit.ts renders this as a
 * report for sign-off and apply-tags.ts executes it. A tag found live that is
 * not listed here is reported as REVIEW and never touched.
 *
 * Tag ids are stable across recategorization (PATCH /tag only changes
 * categoryId), which is what keeps the DJP-Smart smartlists — they reference
 * ids 78 (MT), 79 (DF), 80 (BANGER), 117/140/144 (Quinto/Vado/Pata) — working.
 */

export type TagAction =
  | { action: "keep"; reason: string }
  | { action: "delete"; reason: string }
  | { action: "rename"; newLabel: string; reason: string }
  | { action: "move"; toCategory: string; reason: string }
  | { action: "merge"; intoTagId: number; reason: string };

/** Categories that must exist before moves run (created if missing). */
export const NEW_CATEGORIES: Array<{ label: string; color: string }> = [
  { label: "Tempo", color: "#E67E22" },
];

/** Category to remove once emptied by the moves/merges/deletes below. */
export const RETIRE_CATEGORIES = ["Mood-old"];

/**
 * Smartlists that Phase 3 deletes; tag deletions referenced ONLY by these
 * are allowed ('Prueba' is a test smartlist referencing junk tag #118).
 */
export const SMARTLISTS_TO_DELETE = ["Prueba"];

export const TAG_PLAN: Record<number, TagAction> = {
  // ── Genre ────────────────────────────────────────────────────────────────
  2: { action: "keep", reason: "Alternative" },
  87: { action: "keep", reason: "BBoy — merge target for Timing/BBoy (111)" },
  103: { action: "keep", reason: "BigBeat" },
  6: { action: "keep", reason: "Blues — merge target for duplicate (167)" },
  167: { action: "merge", intoTagId: 6, reason: "duplicate label 'Blues'" },
  7: { action: "keep", reason: "Breaks" },
  9: { action: "keep", reason: "Country" },
  166: { action: "keep", reason: "Deep House" },
  11: { action: "keep", reason: "Disco" },
  12: { action: "keep", reason: "Drum & Bass" },
  14: { action: "keep", reason: "Electro" },
  15: { action: "keep", reason: "Electronica (622 uses; smartlist dep)" },
  17: { action: "keep", reason: "Funky" },
  21: { action: "keep", reason: "Hip-hop — merge target for Brit-HipHop (104)" },
  22: { action: "keep", reason: "House" },
  23: { action: "keep", reason: "Indie (694 uses; smartlist dep)" },
  24: { action: "keep", reason: "Jazz" },
  163: { action: "keep", reason: "Latin" },
  85: { action: "delete", reason: "'Likes' unused; liked-ness lives in Spotify Playlists/Liked" },
  25: { action: "keep", reason: "Metal — unused on tracks but referenced by MT/DF Indie smartlist rules" },
  26: { action: "keep", reason: "Nu Disco" },
  27: { action: "keep", reason: "Pop (472 uses; smartlist dep)" },
  29: { action: "keep", reason: "Punk (smartlist dep)" },
  105: { action: "rename", newLabel: "Reggae", reason: "typo 'Reagge'" },
  33: { action: "keep", reason: "Soul" },
  82: { action: "keep", reason: "Spanish — merge target for Mood-old/Spanish (159)" },
  34: { action: "keep", reason: "Techno" },

  // ── Mood-old → Tempo ─────────────────────────────────────────────────────
  78: { action: "move", toCategory: "Tempo", reason: "MT tempo token (680 uses; smartlist dep)" },
  79: { action: "move", toCategory: "Tempo", reason: "DF tempo token (583 uses; smartlist dep)" },
  77: { action: "move", toCategory: "Tempo", reason: "SL tempo token (219 uses)" },

  // ── Mood-old → Era ───────────────────────────────────────────────────────
  95: { action: "move", toCategory: "Era", reason: "decade tag" },
  96: { action: "move", toCategory: "Era", reason: "decade tag" },
  97: { action: "move", toCategory: "Era", reason: "decade tag" },
  93: { action: "move", toCategory: "Era", reason: "decade tag" },
  94: { action: "move", toCategory: "Era", reason: "decade tag" },
  109: { action: "move", toCategory: "Era", reason: "decade tag" },
  110: { action: "move", toCategory: "Era", reason: "decade tag" },
  162: { action: "move", toCategory: "Era", reason: "decade tag" },

  // ── Mood-old → Mood (real moods still in use) ────────────────────────────
  39: { action: "move", toCategory: "Mood", reason: "Chill (8)" },
  40: { action: "move", toCategory: "Mood", reason: "Dark (10)" },
  161: { action: "move", toCategory: "Mood", reason: "Freak (8)" },
  158: { action: "move", toCategory: "Mood", reason: "Petardo (13)" },
  48: { action: "move", toCategory: "Mood", reason: "Unwind (10)" },
  160: { action: "move", toCategory: "Mood", reason: "Break/Change (7)" },
  46: { action: "move", toCategory: "Mood", reason: "Mellow (2)" },
  49: { action: "move", toCategory: "Mood", reason: "Upbeat (2)" },
  51: { action: "move", toCategory: "Mood", reason: "Warm (1)" },
  50: { action: "move", toCategory: "Mood", reason: "Uplifting (1)" },
  38: { action: "move", toCategory: "Mood", reason: "Calm (1)" },

  // ── Mood-old merges/deletes ──────────────────────────────────────────────
  159: { action: "merge", intoTagId: 82, reason: "duplicate of Genre/Spanish" },
  104: { action: "merge", intoTagId: 21, reason: "Brit-HipHop (1 use) → Hip-hop" },
  37: { action: "delete", reason: "unused mood" },
  41: { action: "delete", reason: "unused mood" },
  42: { action: "delete", reason: "unused mood" },
  43: { action: "delete", reason: "unused mood" },
  44: { action: "delete", reason: "unused mood" },
  45: { action: "delete", reason: "unused mood" },
  47: { action: "delete", reason: "unused mood" },

  // ── Timing ───────────────────────────────────────────────────────────────
  80: { action: "keep", reason: "BANGER (172; BANGERS smartlist dep)" },
  111: { action: "merge", intoTagId: 87, reason: "duplicate of Genre/BBoy" },
  98: { action: "keep", reason: "Beach" },
  58: { action: "keep", reason: "Closer" },
  91: { action: "keep", reason: "Electro Club" },
  101: { action: "keep", reason: "EVX/Joyce50s" },
  84: { action: "delete", reason: "Intro/Change unused" },
  90: { action: "keep", reason: "Jazz Cafe" },
  88: { action: "keep", reason: "Pataghillon" },
  55: { action: "delete", reason: "Peak Hour unused" },
  81: { action: "keep", reason: "QuintoPino (392; Quinto Pino smartlist dep)" },
  106: { action: "keep", reason: "Raritos" },
  108: { action: "keep", reason: "Roadtrip" },
  107: { action: "keep", reason: "Rockabilly" },
  83: { action: "keep", reason: "Sunset/Fireplace" },
  92: { action: "keep", reason: "Vado - maybe" },
  89: { action: "keep", reason: "VadoPermanente" },
  52: { action: "delete", reason: "Warmup unused" },

  // ── Mix ──────────────────────────────────────────────────────────────────
  100: { action: "keep", reason: "2024 year-added marker (consider own category later)" },
  99: { action: "keep", reason: "2025 year-added marker" },
  102: { action: "keep", reason: "2026 year-added marker" },
  69: { action: "keep", reason: "Remix (1)" },
  165: { action: "keep", reason: "Sample (1)" },
  61: { action: "delete", reason: "unused mix tag" },
  62: { action: "delete", reason: "unused mix tag" },
  63: { action: "delete", reason: "unused mix tag" },
  64: { action: "delete", reason: "unused mix tag" },
  65: { action: "delete", reason: "unused mix tag" },
  66: { action: "delete", reason: "unused mix tag" },
  67: { action: "delete", reason: "unused mix tag" },
  68: { action: "delete", reason: "unused mix tag" },
  70: { action: "delete", reason: "unused mix tag" },
  71: { action: "delete", reason: "unused mix tag" },
  72: { action: "delete", reason: "unused mix tag" },
  73: { action: "delete", reason: "unused mix tag" },
  74: { action: "delete", reason: "unused mix tag" },
  75: { action: "delete", reason: "unused mix tag" },
  76: { action: "delete", reason: "unused mix tag" },
  112: { action: "delete", reason: "DionyBerg unused (folder exists under Other DJs)" },
  164: { action: "delete", reason: "unused mix tag" },

  // ── Mood (new set-planning tags — deliberate recent system, kept) ────────
  185: { action: "keep", reason: "American60sSet" },
  173: { action: "keep", reason: "BBoySet (unused but recent set-planning tag)" },
  175: { action: "keep", reason: "BeachSet (unused but recent)" },
  172: { action: "keep", reason: "ElectronicSet" },
  171: { action: "keep", reason: "IndieSet" },
  174: { action: "keep", reason: "JazzSet (unused but recent)" },
  176: { action: "keep", reason: "SunsetFireplaceSet (unused but recent)" },

  // ── Tier ─────────────────────────────────────────────────────────────────
  177: { action: "delete", reason: "Tier/Banger unused, clashes with Timing/BANGER" },
  179: { action: "keep", reason: "Retired (recent tier system)" },
  178: { action: "keep", reason: "Timeless (recent tier system)" },
  181: { action: "keep", reason: "Try" },
  180: { action: "keep", reason: "Works" },

  // ── Era ──────────────────────────────────────────────────────────────────
  182: { action: "keep", reason: "Vado-Era" },

  // ── Spotify Playlists: keep — real markers/playlists ─────────────────────
  86: { action: "keep", reason: "-TODO workflow marker (128)" },
  197: { action: "keep", reason: "All-Likes (880)" },
  196: { action: "keep", reason: "251207 all-likes snapshot marker (880)" },
  148: { action: "keep", reason: "2601-Back liked snapshot (340)" },
  147: { action: "keep", reason: "Liked (548)" },
  157: { action: "keep", reason: "Relocate workflow marker (331)" },
  207: { action: "keep", reason: "Eventos (107)" },
  204: { action: "keep", reason: "My Shazam Tracks (223)" },
  202: { action: "keep", reason: "Fruittuin van west (87)" },
  187: { action: "keep", reason: "Como electricista na auga (84)" },
  168: { action: "keep", reason: "SXSW (12)" },
  140: { action: "keep", reason: "Vado — SMARTLIST DEPENDENCY (id 226)" },
  144: { action: "keep", reason: "Pata — SMARTLIST DEPENDENCY (id 227)" },
  117: { action: "keep", reason: "Quinto — SMARTLIST DEPENDENCY (id 228)" },
  208: { action: "keep", reason: "1 Lusco Fusco - Importada (8)" },
  205: { action: "keep", reason: "25 BDay Tair… (6)" },
  169: { action: "keep", reason: "24 House MT - Quinto pino (6)" },
  194: { action: "keep", reason: "8. 80's (11)" },
  150: { action: "keep", reason: "Joyce-50 (8)" },
  206: { action: "keep", reason: "bit of everything (3)" },
  146: { action: "keep", reason: "09 DF Electronica (8)" },
  192: { action: "keep", reason: "26 QP - DF (1)" },
  142: { action: "keep", reason: "Pop-fever (1)" },
  191: { action: "keep", reason: "Thomas Bangalter B2B Fred Again Setlist — merge target" },

  // ── Spotify Playlists: structural/numeric fragments → delete ─────────────
  114: { action: "delete", reason: "structural fragment 'DJP' (on 1,774 tracks, zero info)" },
  152: { action: "delete", reason: "structural fragment 'djp'" },
  123: { action: "delete", reason: "structural fragment 'Genre'" },
  116: { action: "delete", reason: "structural fragment 'Venue'" },
  124: { action: "delete", reason: "structural fragment 'XX'" },
  139: { action: "delete", reason: "structural fragment '__'" },
  122: { action: "delete", reason: "bare year fragment '25'" },
  115: { action: "delete", reason: "bare year fragment '26'" },
  138: { action: "delete", reason: "bare year fragment '24'" },
  141: { action: "delete", reason: "bare number fragment '11'" },
  201: { action: "delete", reason: "monthly fragment '2501' (playlists carry this info)" },
  203: { action: "delete", reason: "monthly fragment '2503'" },
  200: { action: "delete", reason: "monthly fragment '2505'" },
  199: { action: "delete", reason: "monthly fragment '2506'" },
  198: { action: "delete", reason: "monthly fragment '2510'" },
  195: { action: "delete", reason: "monthly fragment '2512' (unused)" },
  137: { action: "delete", reason: "session-date fragment '250725'" },
  186: { action: "delete", reason: "prefix fragment 'XDF' (info in 'Como electricista…')" },
  149: { action: "delete", reason: "prefix fragment 'EVX' (info in 'Joyce-50')" },
  136: { action: "delete", reason: "'quintopino' redundant with Timing/QuintoPino (392)" },
  143: { action: "delete", reason: "'vadopermanente' redundant with Timing/VadoPermanente" },
  135: { action: "delete", reason: "'electronica' redundant with Genre/Electronica (622)" },
  134: { action: "delete", reason: "'hiphop' redundant with Genre/Hip-hop" },
  133: { action: "delete", reason: "'bboy' redundant with Genre/BBoy" },
  145: { action: "delete", reason: "'Bboy' case-dupe, redundant with Genre/BBoy" },
  132: { action: "delete", reason: "'BBoy-HipHop' playlist-name fragment; genres cover it" },
  125: { action: "delete", reason: "'Funk' fragment; Genre/Funky covers it" },
  189: { action: "delete", reason: "'mustplaythis' fragment (1)" },
  190: { action: "delete", reason: "'MustPlay' fragment (1)" },
  170: { action: "delete", reason: "'probando-uno-dos' test playlist tag" },

  // ── Spotify Playlists: merge ─────────────────────────────────────────────
  151: { action: "merge", intoTagId: 191, reason: "dupe 'Fred Again..' vs 'Fred Again' (1 use)" },

  // ── Spotify Playlists: unused → delete ───────────────────────────────────
  118: { action: "delete", reason: "unused; NOTE: referenced by test smartlist 'Prueba' (217)" },
  119: { action: "delete", reason: "unused 'chapi'" },
  120: { action: "delete", reason: "unused 'spotify'" },
  121: { action: "delete", reason: "unused 'PXD'" },
  126: { action: "delete", reason: "unused 'jazz'" },
  127: { action: "delete", reason: "unused 'funk'" },
  128: { action: "delete", reason: "unused 'soul'" },
  129: { action: "delete", reason: "unused 'indie'" },
  130: { action: "delete", reason: "unused 'sl'" },
  131: { action: "delete", reason: "unused 'df'" },
  183: { action: "delete", reason: "unused 'BANGERS-QP'" },
  184: { action: "delete", reason: "unused 'QuitoPino' (typo dupe of quintopino)" },
  188: { action: "delete", reason: "unused 'DJ Permanente #mustplaythis'" },
  193: { action: "delete", reason: "unused 'Dave DJ'" },
};
