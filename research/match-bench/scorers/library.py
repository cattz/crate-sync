"""Options 1-2: rapidfuzz with no music rules (the 'library floor')."""

from rapidfuzz import fuzz, utils
from anyascii import anyascii

from corpus import Pair


def _exp(p: Pair) -> str:
    return f"{p.expected.artist} - {p.expected.title}"


def wratio(p: Pair) -> float:
    """1: WRatio on raw strings, rapidfuzz default_process only."""
    return fuzz.WRatio(_exp(p), p.raw_text, processor=utils.default_process) / 100


def _proc(s: str) -> str:
    return utils.default_process(anyascii(s))


def token_set(p: Pair) -> float:
    """2a: token_set_ratio + anyascii folding."""
    return fuzz.token_set_ratio(_exp(p), p.raw_text, processor=_proc) / 100


def token_sort(p: Pair) -> float:
    """2b: token_sort_ratio + anyascii folding."""
    return fuzz.token_sort_ratio(_exp(p), p.raw_text, processor=_proc) / 100
