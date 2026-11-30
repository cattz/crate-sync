"""Option 8: DJ parser + rapidfuzz. Version is a compared field, not junk.

score = sqrt(artist * title_base) * version_factor, best path reading wins.
- artist: 1.0 when the main expected artist appears whole in the reading's
  artist (0.95 for another credited artist), else best ratio / token_sort.
- title: max(ratio, token_sort_ratio) on folded title_base, or ratio on the
  full folded titles (subtitles).
"""

from functools import lru_cache
from math import sqrt

from rapidfuzz import fuzz

from corpus import Pair
from djparse import fold, parse_title, split_artists, version_factor


@lru_cache(maxsize=None)
def _parse(t: str):
    return parse_title(t)


@lru_cache(maxsize=None)
def _artists(a: str) -> tuple[str, ...]:
    return tuple(x for x in (fold(y) for y in split_artists(a)) if x)


def artist_sim(exp: tuple[str, ...], cand_raw: str) -> float:
    if not cand_raw or not exp:
        return 0.0
    cand_all = fold(cand_raw)
    cands = _artists(cand_raw) or (cand_all,)
    # NOT token_set_ratio: it scores 100 when one side's tokens are a subset,
    # so a folder named "Music" would match "Paris Music" / "Stage: Soul Music".
    best = fuzz.token_sort_ratio(" ".join(exp), " ".join(cands)) / 100
    for e in exp:
        if f" {e} " in f" {cand_all} ":
            return 1.0 if e == exp[0] else max(best, 0.95)
        for c in cands:
            best = max(best, fuzz.ratio(e, c) / 100)
    return best


def score(p: Pair, use_version: bool = True) -> float:
    ep = _parse(p.expected.title)
    exp_artists = _artists(p.expected.artist)
    et, et_full = fold(ep.title_base), fold(p.expected.title)
    best = 0.0
    for r in p.readings:
        cp = _parse(r.title)
        ct = fold(cp.title_base)
        if not ct:
            continue
        # full-title pass catches subtitles written "- Sub" on Spotify, "(Sub)" in files
        t = max(fuzz.ratio(et, ct), fuzz.token_sort_ratio(et, ct),
                fuzz.ratio(et_full, fold(r.title))) / 100
        # featured artists in the filename title count as artist evidence
        a = max(artist_sim(exp_artists, r.artist),
                artist_sim(exp_artists, ", ".join(cp.featured)) * 0.9 if cp.featured else 0.0)
        best = max(best, sqrt(a * t) * (version_factor(ep, cp) if use_version else 1.0))
    return best


def score_no_version(p: Pair) -> float:
    """8b ablation: same parser, version ignored (what the cleaners do)."""
    return score(p, use_version=False)
