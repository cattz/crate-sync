"""Option 4: port of spotDL spotdl/utils/matching.py (MIT), filename-only.

Kept: slug + sorted-word name ratio, second name pass with artists filled in,
common-word gate, FORBIDDEN_WORDS -15 each, main-artist / other-artists
scoring with ARTIST_JOIN_WORDS, fixup3, gates name<=60 and artists<70,
average of artists and name.
Dropped (no data at stage 1 / YouTube-only): album, duration, explicit,
fixup1/fixup2 (channel name), verified-result logic.
Slugify approximated with anyascii + [^a-z0-9] -> '-'.
"""

import re
from itertools import product

from anyascii import anyascii
from rapidfuzz.fuzz import ratio

from corpus import Pair

FORBIDDEN_WORDS = ["bassboosted", "remix", "remastered", "remaster", "reverb", "bassboost",
                   "live", "acoustic", "8daudio", "concert", "acapella", "slowed",
                   "instrumental", "cover", "karaoke"]
ARTIST_JOIN_WORDS = ["feat", "ft", "featuring", "with", "mit", "x", "and", "und", "vs"]


def slugify(s: str) -> str:
    s = anyascii(s or "").lower().replace("'", "")
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", s)).strip("-")


def contains_words(w: str, s: str) -> bool:
    return bool(w) and f"-{w}-" in f"-{s}-"


def based_sort(strings, based_on):
    strings.sort(); based_on.sort()
    m = {v: i for i, v in enumerate(based_on)}
    strings = sorted(strings, key=lambda x: m.get(x, -1), reverse=True)
    based_on.reverse()
    return strings, based_on


def fill_string(strings, main, check):
    final = main; test = final.replace("-", ""); simple = check.replace("-", "")
    for s in strings:
        sl = slugify(s).replace("-", "")
        if sl in simple and sl not in test:
            final += f"-{sl}"; test += sl
    return final


def main_artist_match(song_artists, res_artists) -> float:
    if not res_artists:
        return 0.0
    sa, ra = list(map(slugify, song_artists)), list(map(slugify, res_artists))
    ssa, sra = based_sort(sa[:], ra[:])
    main, rmain = slugify(song_artists[0]), sra[0]
    if len(song_artists) > 1 and len(res_artists) == 1:
        left = f"-{rmain}-"
        for a in sorted(sa, key=len, reverse=True):
            if a:
                left = left.replace(f"-{a}-", "-", 1)
        lw = [w for w in left.split("-") if w and w not in ARTIST_JOIN_WORDS]
        if contains_words(main, rmain) and not lw:
            return 100.0
        sp = ratio(main.replace("-", ""), rmain.replace("-", ""))
        return sp if sp >= 85 else 0.0
    m = ratio(main, rmain)
    if m < 50 and len(sa) > 1:
        for x, y in product(sa[:2], sra[:2]):
            m = max(m, ratio(x, y))
    return m


def other_artists_match(song_artists, res_artists, res_name, song_name) -> float:
    if len(song_artists) == 1 or not res_artists:
        return 0.0
    if len(res_artists) == 1:
        sra, srn = slugify(res_artists[0]), slugify(res_name)
        ssn = slugify(re.split(r"\s(?:[(\[]\s*(?:feat|ft|featuring|with)\b|(?:feat|ft|featuring)\b)",
                               song_name, maxsplit=1, flags=re.I)[0])
        if contains_words(ssn, srn):
            sta = f"-{srn}-".replace(f"-{ssn}-", "-", 1)
        else:
            w = srn.split("-")
            j = next((i for i, x in enumerate(w) if x in ARTIST_JOIN_WORDS), len(w))
            sta = "-".join(w[j + 1:])
        main = slugify(song_artists[0])
        soa = f"-{sra}-".replace(f"-{main}-", "-", 1)
        sota = f"-{sta}-".replace(f"-{main}-", "-", 1)
        found = 0
        for a in map(slugify, song_artists[1:]):
            if contains_words(main, a):
                found += contains_words(a, sra) or contains_words(a, sta)
            else:
                found += contains_words(a, soa) or contains_words(a, sota)
        return found / (len(song_artists) - 1) * 100
    l1, l2 = based_sort(list(map(slugify, song_artists)), list(map(slugify, res_artists)))
    l1, l2 = l1[1:], l2[1:]
    from itertools import zip_longest
    tot = sum(ratio(a or "", b or "") for a, b in zip_longest(l1, l2))
    return tot / len(l1)


def name_match(song_name, song_artists, res_name) -> float:
    rn, sn = slugify(res_name), slugify(song_name)
    a, b = based_sort(rn.split("-"), sn.split("-"))
    m = ratio("-".join(a), "-".join(b))
    if m <= 75:
        t1 = fill_string(song_artists, rn, slugify(f"{', '.join(song_artists)} - {song_name}"))
        t2 = fill_string(song_artists, slugify(f"{', '.join(song_artists)} - {song_name}"), t1)
        x, y = based_sort(t1.split("-"), t2.split("-"))
        m = max(m, ratio("-".join(x), "-".join(y)))
    return m


def score_reading(song_name: str, song_artists: list[str], res_name: str, res_artist: str) -> float:
    res_artists = [res_artist] if res_artist else []
    words = [w for w in slugify(song_name).split("-") if w]
    if not any(w in slugify(res_name).replace("-", "") for w in words):
        return 0.0  # check_common_word
    am = main_artist_match(song_artists, res_artists)
    am += other_artists_match(song_artists, res_artists, res_name, song_name)
    am /= 2 if len(song_artists) > 1 else 1
    if not (am > 70 or not res_artists or len(res_artists) > 1 or len(song_artists) == 1):
        fx = ratio(slugify(res_name), slugify(f"{song_artists[0]} - {song_name}"))
        if fx >= 80:
            am = min((am + fx) / 2, 100)
    nm = name_match(song_name, song_artists, res_name)
    sn, rn = slugify(song_name).replace("-", ""), slugify(res_name).replace("-", "")
    nm -= 15 * sum(1 for w in FORBIDDEN_WORDS if w in rn and w not in sn)
    if nm <= 60 or am < 70:
        return 0.0
    return min((am + nm) / 2, 100) / 100


def score(p: Pair) -> float:
    arts = p.expected.artists
    return max((score_reading(p.expected.title, arts, r.title, r.artist) for r in p.readings), default=0.0)
