"""Option 5: port of beets autotag/distance.py string_dist (MIT).

Track distance with beets' default weights title=3, artist=2 (length and
track_id unavailable at stage 1). score = 1 - weighted distance.
"""

import re

from jellyfish import levenshtein_distance
from unidecode import unidecode

from corpus import Pair

SD_END_WORDS = ["the", "a", "an"]
SD_PATTERNS = [
    (r"^the ", 0.1),
    (r"[\[\(]?(ep|single)[\]\)]?", 0.0),
    (r"[\[\(]?(featuring|feat|ft)[\. :].+", 0.1),
    (r"\(.*?\)", 0.3),
    (r"\[.*?\]", 0.3),
    (r"(, )?(pt\.|part) .+", 0.2),
]
SD_REPLACE = [(r"&", "and")]
VA_ARTISTS = ("", "various artists", "various", "va", "unknown")


def _basic(a: str, b: str) -> float:
    a = re.sub(r"[^a-z0-9]", "", unidecode(a).lower())
    b = re.sub(r"[^a-z0-9]", "", unidecode(b).lower())
    if not a and not b:
        return 0.0
    return levenshtein_distance(a, b) / float(max(len(a), len(b)))


def string_dist(a: str | None, b: str | None) -> float:
    if a is None and b is None:
        return 0.0
    if a is None or b is None:
        return 1.0
    a, b = a.lower(), b.lower()
    for w in SD_END_WORDS:
        if a.endswith(f", {w}"):
            a = f"{w} {a[: -len(w) - 2]}"
        if b.endswith(f", {w}"):
            b = f"{w} {b[: -len(w) - 2]}"
    for pat, rep in SD_REPLACE:
        a, b = re.sub(pat, rep, a), re.sub(pat, rep, b)
    base = _basic(a, b)
    pen = 0.0
    for pat, w in SD_PATTERNS:
        ca, cb = re.sub(pat, "", a), re.sub(pat, "", b)
        if ca != a or cb != b:
            cd = _basic(ca, cb)
            delta = max(0.0, base - cd)
            if delta == 0.0:
                continue
            a, b, base = ca, cb, cd
            pen += w * delta
    return base + pen


def score(p: Pair) -> float:
    best = 0.0
    for r in p.readings:
        td = min(string_dist(p.expected.title, r.title), 1.0)
        ad = 1.0 if r.artist.lower() in VA_ARTISTS else min(string_dist(p.expected.artist, r.artist), 1.0)
        best = max(best, 1 - (3 * td + 2 * ad) / 5)
    return best
