"""Option 6: ListenBrainz MBID mapper rules (mbid_mapper.py), approximated.

prepare_query + detune; quality tiers by absolute Levenshtein distance on
each field: exact 1.0, <=2 'high' 0.9, <=5 'medium' 0.75; detuned matches
capped at 'low' 0.5 (<=2) / 0.4 (<=5). The real mapper first retrieves
candidates through Typesense; here every path reading is a candidate.
"""

import re

from rapidfuzz.distance import Levenshtein
from unidecode import unidecode

from corpus import Pair


def prepare(s: str) -> str:
    s = re.sub(r"\s+-\s+\d{4}.*master.*$", "", s or "", flags=re.I)
    s = re.sub(r"[^\w ]+", "", s)
    return unidecode(re.sub(r"\s+", " ", s).strip().lower())


_TITLE_CUTS = ["(", "[", " ft ", " ft. ", " feat ", " feat. ", " featuring ", " - "]
_ARTIST_CUTS = _TITLE_CUTS + [",", " with ", " & "]


def detune(s: str, cuts) -> str:
    low = s.lower()
    idx = min((low.find(c) for c in cuts if low.find(c) > 0), default=-1)
    return s[:idx].strip() if idx > 0 else s


def _tier(ea, et, ra, rt, detuned: bool) -> float:
    da = Levenshtein.distance(prepare(ea), prepare(ra))
    dt = Levenshtein.distance(prepare(et), prepare(rt))
    d = max(da, dt)
    if not prepare(ra) or not prepare(rt):
        return 0.0
    if not detuned:
        return 1.0 if d == 0 else 0.9 if d <= 2 else 0.75 if d <= 5 else 0.0
    return 0.5 if d <= 2 else 0.4 if d <= 5 else 0.0


def score(p: Pair) -> float:
    ea, et = p.expected.artist, p.expected.title
    best = 0.0
    for r in p.readings:
        ra, rt = r.artist, r.title
        s = _tier(ea, et, ra, rt, False)
        if s < 1.0:
            s = max(s,
                    _tier(detune(ea, _ARTIST_CUTS), et, detune(ra, _ARTIST_CUTS), rt, True),
                    _tier(detune(ea, _ARTIST_CUTS), detune(et, _TITLE_CUTS),
                          detune(ra, _ARTIST_CUTS), detune(rt, _TITLE_CUTS), True),
                    _tier(ea, detune(et, _TITLE_CUTS), ra, detune(rt, _TITLE_CUTS), True))
        best = max(best, s)
    return best
