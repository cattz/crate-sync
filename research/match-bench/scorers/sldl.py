"""Option 7: sldl / Sockseek filename conditions (FileConditions.cs, Utils.cs).

No similarity number: boolean flags ranked lexicographically, as sldl's
ResultSorter does for identity (quality flags are out of scope):
strict title > fuzzy title > strict artist > fuzzy artist > no unrequested
version tag. Packed into 0..1 so the bench can threshold it.
"""

import re

from unidecode import unidecode

from corpus import Pair, split_remote_path, strip_ext

_INVALID = set(':|?><*"')
_BOUNDARY = set("-|.\\/_—–―()[]{}<>「」【】『』《》,:?!;@#*=+'\"‘’“”$^&`~～%•·«»")
_SPECIAL = set(";:'\"|?!<>*/\\[]{}()-–—―&%^$#@+=`~_‘’“”")
_VERSION = re.compile(r"\b(remix|rmx|edit|extended|live|acoustic|instrumental|dub|vip|"
                      r"bootleg|rework|karaoke|cover|mix)\b", re.I)


def strict_pre(s: str) -> str:
    s = "".join(" " if (c == "_" or c in _INVALID) else c for c in s)
    s = unidecode(s)
    return re.sub(r" +", " ", s).strip()


def fuzzy_pre(s: str) -> str:
    s = "".join(" " if c in _SPECIAL else c for c in s)
    return re.sub(r"\s+", " ", unidecode(s)).strip()


def contains_boundary(hay: str, needle: str, skip_ws: bool) -> bool:
    if not needle:
        return True
    hay_l, nd = hay.lower(), needle.lower()
    i = hay_l.find(nd)
    while i != -1:
        li, ri = i - 1, i + len(nd)
        if skip_ws:
            while li >= 0 and hay_l[li].isspace():
                li -= 1
            while ri < len(hay_l) and hay_l[ri].isspace():
                ri += 1
            left = li < 0 or (li < i - 1 and hay_l[li].isdigit()) or hay_l[li] in _BOUNDARY
            right = ri >= len(hay_l) or hay_l[ri] in _BOUNDARY
        else:
            left = li < 0 or hay_l[li].isspace() or hay_l[li] in _BOUNDARY
            right = ri >= len(hay_l) or hay_l[ri].isspace() or hay_l[ri] in _BOUNDARY
        if left and right:
            return True
        i = hay_l.find(nd, i + 1)
    return False


def remove_ft(s: str) -> str:
    m = re.search(r"\s*[(\[]?\s*\b(feat\.|ft\.)[^)\]]*[)\]]?", s, re.I)
    return (s[: m.start()] + s[m.end():]).strip() if m else s


def score(p: Pair) -> float:
    segs = split_remote_path(p.path)
    base = strip_ext(segs[-1]) if segs else p.path
    full = "\\".join(segs[:-1] + [base])
    title, artist = p.expected.title, p.expected.artists[0]
    # Spotify " - Radio Edit" style suffixes are part of sldl's title too; try both
    titles = {title, remove_ft(title), re.split(r"\s+-\s+", title)[0]}

    st = any(contains_boundary(strict_pre(base), strict_pre(t), True) for t in titles if t)
    ft = any(contains_boundary(fuzzy_pre(base), fuzzy_pre(t), True) for t in titles if t)
    sa = contains_boundary(strict_pre(full), strict_pre(artist), False)
    fa = contains_boundary(fuzzy_pre(full), fuzzy_pre(artist), False)
    unreq = {m.lower() for m in _VERSION.findall(base)} - {m.lower() for m in _VERSION.findall(title)}
    nv = not unreq
    bits = (st << 4) | (ft << 3) | (sa << 2) | (fa << 1) | nv
    return bits / 31
