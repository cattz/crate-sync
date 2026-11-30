"""DJ-aware title/artist parser (option 8).

Off-the-shelf cleaners (ListenBrainz guff list, spotDL forbidden words,
web-scrobbler metadata-filter) DROP remix / mix / edit info. For a DJ that
info identifies the recording, so here it is parsed into a `version` that is
compared instead of thrown away.

Rules borrowed from:
- lb-matching-tools: trailing bracket groups, feat. regex, guarded dash split
- sldl RemoveFt: drop "feat./ft." up to the closing bracket
- beets string_dist: "x, The" -> "the x", & -> and
- spotDL ARTIST_JOIN_WORDS (+ DJ extras: x, vs, pres., b2b)
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from anyascii import anyascii

# ---------------------------------------------------------------------------
# Normalisation
# ---------------------------------------------------------------------------

def fold(s: str) -> str:
    """ASCII-fold, lowercase, & -> and, punctuation -> space, collapse."""
    s = anyascii(s or "").lower()
    s = s.replace("&", " and ").replace("+", " and ")
    s = re.sub(r"[’'`´]", "", s)  # don't -> dont, so it matches "dont"
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def move_article(s: str) -> str:
    """'Beatles, The' -> 'The Beatles' (beets SD_END_WORDS)."""
    m = re.match(r"^(.*),\s*(the|a|an)$", s.strip(), re.I)
    return f"{m.group(2)} {m.group(1)}" if m else s


ARTIST_SPLIT = re.compile(
    r"\s*(?:,|;|/|\s&\s|\s\+\s|\sand\s|\sx\s|\sX\s|\svs\.?\s|\sfeat\.?\s|\sft\.?\s|\sfeaturing\s|\swith\s|\spres\.?\s|\sb2b\s)\s*",
    re.I,
)


def split_artists(s: str) -> list[str]:
    parts = [move_article(p) for p in ARTIST_SPLIT.split(s or "") if p and p.strip()]
    return [p.strip() for p in parts if p.strip()]


# ---------------------------------------------------------------------------
# Version vocabulary
# ---------------------------------------------------------------------------

# Neutral: describe the same recording as the plain title.
NEUTRAL = re.compile(
    r"\b(original( mix| version)?|album version|single version|"
    r"(\d{4} )?(digital(ly)? )?remaster(ed)?( version)?( \d{4})?|mono|stereo|explicit|clean|"
    r"dirty|bonus( track)?|from .+|deluxe( edition)?|official( audio| video)?|"
    r"(19|20)\d\d)\b",
    re.I,
)

# Version kinds that make a different recording. Order matters: first hit wins
# for the kind label, but `remixer` is captured separately.
KINDS: list[tuple[str, re.Pattern[str]]] = [
    ("karaoke", re.compile(r"\b(karaoke|in the style of|tribute|made famous|cover version|as made famous)\b", re.I)),
    ("remix", re.compile(r"\b(remix|rmx|re-?mix|bootleg|re-?work|refix|flip|vip|re-?edit|edit by)\b", re.I)),
    ("dub", re.compile(r"\bdub\b", re.I)),
    ("extended", re.compile(r"\b(extended|club mix|12\"?( inch)?( version| mix)?|long version|full length)\b", re.I)),
    ("radio", re.compile(r"\b(radio( edit| mix| version)?|short (edit|version)|7\"?( inch)?|single edit|edit)\b", re.I)),
    ("live", re.compile(r"\b(live|in concert|unplugged|session)\b", re.I)),
    ("acoustic", re.compile(r"\b(acoustic|stripped)\b", re.I)),
    ("instrumental", re.compile(r"\b(instrumental|inst\.?)\b", re.I)),
    ("acapella", re.compile(r"\b(a ?cap+el+a)\b", re.I)),
    ("demo", re.compile(r"\b(demo|outtake|alternate( take| version)?|take \d+)\b", re.I)),
    ("slowed", re.compile(r"\b(slowed|sped up|nightcore|reverb|8d)\b", re.I)),
    ("mix", re.compile(r"\b(mix|version)\b", re.I)),  # "X Mix" not caught above (e.g. "Dub Mix" handled by dub)
]

FEAT = re.compile(r"[\[(]?\s*\b(feat\.?|ft\.?|featuring|with)\s+([^)\]]+)[)\]]?", re.I)
BRACKETS = re.compile(r"[\[({]([^\])}]*)[\])}]")
# Spotify style: "Title - Radio Edit", "Title - 2012 Remaster", "Title - X Remix"
DASH_SUFFIX = re.compile(r"\s+[-–—]\s+(?P<suffix>[^-–—]+)$")
# Filename junk after the title: "132", "8A", "- www.site.com", "[FLAC]" handled by brackets
JUNK_TAIL = re.compile(
    r"(\s+\d{2,3}(\s*bpm)?|\s+\d{1,2}[ab]|\s*-?\s*www\.\S+|\s+-\s*$"
    r"|\s+(clean|dirty|explicit|quick hit))+$",  # DJ-pool tails
    re.I,
)


INLINE_TAIL = re.compile(
    r"\s+(original mix|extended mix|extended version|club mix|radio edit|radio mix|radio version|"
    r"short version|short edit|single edit|dub mix|instrumental|acapella|a cappella|remix|rmx|"
    r"edit|mix)$",
    re.I,
)


@dataclass
class Parsed:
    title_base: str
    version: str = ""  # "" = plain / neutral
    remixer: str = ""
    featured: list[str] = field(default_factory=list)
    descriptors: list[str] = field(default_factory=list)


def classify(desc: str) -> tuple[str, str]:
    """Version kind and remixer (if any) for one descriptor like 'Soulwax Remix'."""
    d = desc.strip()
    for kind, rx in KINDS:
        m = rx.search(d)
        if m:
            remixer = ""
            if kind in ("remix", "dub", "extended", "mix"):
                remixer = re.sub(r"['’]s\s*$", "", d[: m.start()]).strip(" -")
            if kind == "mix" and re.fullmatch(r"(original|album|single)", fold(remixer) or "x"):
                return "", ""
            return kind, fold(remixer)
    return "", ""


def is_version_descriptor(desc: str) -> bool:
    return bool(NEUTRAL.fullmatch(desc.strip()) or NEUTRAL.search(desc) or classify(desc)[0])


def parse_title(title: str) -> Parsed:
    t = (title or "").replace("_", " ").strip()
    t = re.sub(r"^\d{1,3}\s*[-._]+\s*", "", t)  # "03 - Title" left over in a reading's title
    t = JUNK_TAIL.sub("", t).strip()
    featured: list[str] = []
    descriptors: list[str] = []

    # feat. inside or outside brackets (sldl RemoveFt + lb feat regex)
    for m in FEAT.finditer(t):
        featured += split_artists(m.group(2))
    t = FEAT.sub(" ", t)

    # bracket groups anywhere
    for m in BRACKETS.finditer(t):
        inner = m.group(1).strip()
        if inner:
            descriptors.append(inner)
    t = BRACKETS.sub(" ", t)
    t = JUNK_TAIL.sub("", re.sub(r"\s+", " ", t).strip()).strip()

    # Spotify dash suffixes, possibly repeated ("Title - Extended Mix - 2010 Remaster")
    while True:
        m = DASH_SUFFIX.search(t)
        if not m or not is_version_descriptor(m.group("suffix")):
            break
        # never leave just a track number ("03 - Title Mix" read as a suffix)
        if re.fullmatch(r"[\d\s.\-]*", t[: m.start()]):
            break
        descriptors.append(m.group("suffix").strip())
        t = t[: m.start()]

    # Unbracketed trailing phrases in filenames ("Playtime Club Mix")
    while True:
        m = INLINE_TAIL.search(t)
        if not m:
            break
        head = t[: m.start()]
        if len(head.strip()) < len(t) / 3 or re.fullmatch(r"[\d\s.\-]*", head):
            break
        descriptors.append(m.group(1))
        t = head

    version, remixer = "", ""
    for d in descriptors:
        kind, rmx = classify(d)
        if kind and (not version or version == "mix"):
            version, remixer = kind, rmx or remixer
    return Parsed(re.sub(r"\s+", " ", t).strip(" -"), version, remixer, featured, descriptors)


# Kinds a Spotify plain title most often maps to in a DJ crate (same audio)
_COMPATIBLE = {
    frozenset({"", "mix"}),
    frozenset({"extended", "mix"}),
}


def version_factor(exp: Parsed, cand: Parsed) -> float:
    """1.0 when versions agree; lower when they name different recordings."""
    a, b = exp.version, cand.version
    if "karaoke" in (a, b) and a != b:
        return 0.2
    if a == b:
        if a in ("remix", "dub") and exp.remixer and cand.remixer:
            return 1.0 if (exp.remixer in cand.remixer or cand.remixer in exp.remixer) else 0.55
        return 1.0
    if frozenset({a, b}) in _COMPATIBLE:
        return 0.95
    if "remix" in (a, b) or "dub" in (a, b):
        return 0.55
    if {a, b} <= {"", "radio", "extended"}:
        return 0.85  # edit lengths: same song, different cut
    return 0.65  # live / acoustic / instrumental / demo vs studio
