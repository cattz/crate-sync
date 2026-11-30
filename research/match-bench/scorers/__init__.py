"""Scorer registry. Each scorer: Pair -> float in [0, 1]."""

from . import beets, dj, lbclean, lbmapper, library, sldl, spotdl

SCORERS = {
    "1-rapidfuzz-WRatio": library.wratio,
    "2a-rapidfuzz-token_set": library.token_set,
    "2b-rapidfuzz-token_sort": library.token_sort,
    "3-lb-matching-tools": lbclean.score,
    "4-spotdl-port": spotdl.score,
    "5-beets-string_dist": beets.score,
    "6-listenbrainz-mapper": lbmapper.score,
    "7-sldl-flags": sldl.score,
    "8-dj-parser": dj.score,
    "8b-dj-parser-no-version": dj.score_no_version,
}
