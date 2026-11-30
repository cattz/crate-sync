"""Option 3: ListenBrainz lb-matching-tools MetadataCleaner + rapidfuzz.

Cleaner applied to both sides, then rapidfuzz ratio on artist and title;
best reading of the path wins; combined as sqrt(artist * title).
"""

from functools import lru_cache
from math import sqrt

from lb_matching_tools.cleaner import MetadataCleaner
from rapidfuzz import fuzz

from corpus import Pair
from djparse import fold

_cleaner = MetadataCleaner()


@lru_cache(maxsize=None)
def _rec(s: str) -> str:
    return fold(_cleaner.clean_recording(s)) if s else ""


@lru_cache(maxsize=None)
def _art(s: str) -> str:
    return fold(_cleaner.clean_artist(s)) if s else ""


def score(p: Pair) -> float:
    et, ea = _rec(p.expected.title), _art(p.expected.artist)
    best = 0.0
    for r in p.readings:
        t = fuzz.ratio(et, _rec(r.title)) / 100
        a = fuzz.ratio(ea, _art(r.artist)) / 100 if r.artist else 0.0
        best = max(best, sqrt(a * t))
    return best
