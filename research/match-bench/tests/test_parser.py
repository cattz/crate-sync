"""Parser and path-reading cases, several taken from docs/matching-changelog.md."""

import pytest

from corpus import Expected, Pair, readings_from_path, strip_track_number
from djparse import fold, parse_title, split_artists, version_factor
from scorers import dj, sldl


@pytest.mark.parametrize("title,base,version,remixer", [
    ("Silence - Radio Edit", "Silence", "radio", ""),
    ("memories - Nordfold Remix", "memories", "remix", "nordfold"),
    ("There's No Other Way - 2012 Remaster", "There's No Other Way", "", ""),
    ("House Music Machine (Original Mix)", "House Music Machine", "", ""),
    ("Nervous Tics [DJ Tennis Remix]", "Nervous Tics", "remix", "dj tennis"),
    ("Jazzmin (Extended Mix)", "Jazzmin", "extended", ""),
    ("Guilt (Instrumental)", "Guilt", "instrumental", ""),
    ("It's The Nighttime - Live at ACL", "It's The Nighttime", "live", ""),  # Josh Rouse (changelog)
    ("Seventeen (Soulwax Remix)", "Seventeen", "remix", "soulwax"),
    ("Mr. Brightside (Extended Mix) Clean 132", "Mr. Brightside", "extended", ""),
    ("Wasted (feat. Alice Gray)", "Wasted", "", ""),
    ("Beto's Horns - fred remix", "Beto's Horns", "remix", "fred"),
    # dash split must not eat the title (bench FN, Starsailor)
    ("03 - Four to the Floor Thin White Duke mix short version",
     "Four to the Floor Thin White Duke", "radio", ""),
    ("Playtime Club Mix", "Playtime", "extended", ""),
])
def test_parse_title(title, base, version, remixer):
    p = parse_title(title)
    assert (p.title_base, p.version, p.remixer) == (base, version, remixer)


def test_feat_goes_to_featured():
    assert parse_title("For The Love feat. Amy True").featured == ["Amy True"]


def test_karaoke_detected():
    # AVID All Stars "... In The Style Of" (changelog bg85)
    assert parse_title("Mr. Brightside (In The Style Of The Killers)").version == "karaoke"


def test_split_artists_dj_joiners():
    assert split_artists("Vice & LOML") == ["Vice", "LOML"]
    assert split_artists("Riva Starr x Gavin Holligan vs Soul Speech") == ["Riva Starr", "Gavin Holligan", "Soul Speech"]
    assert split_artists("Beatles, The") == ["Beatles", "The"]  # comma split wins; article move applies to whole names
    assert fold("Arde Bogotá & Co") == "arde bogota and co"


def test_version_factor():
    plain, ext, rmx = parse_title("Jazzmin"), parse_title("Jazzmin (Extended Mix)"), parse_title("Jazzmin (X Remix)")
    assert version_factor(plain, plain) == 1.0
    assert version_factor(plain, ext) < 1.0
    assert version_factor(plain, rmx) < version_factor(plain, ext)
    assert version_factor(parse_title("A (Soulwax Remix)"), parse_title("A (Soulwax Remix)")) == 1.0
    assert version_factor(parse_title("A (Soulwax Remix)"), parse_title("A (Moby Remix)")) < 1.0


@pytest.mark.parametrize("raw,out", [
    ("01 - Title", "Title"), ("01. Title", "Title"), ("2-Title", "Title"),
    ("01 One More Time", "One More Time"), ("50 Cent - In Da Club", "50 Cent - In Da Club"),
])
def test_strip_track_number(raw, out):
    assert strip_track_number(raw) == out


def test_readings_album_rip():
    rs = readings_from_path(r"@@abc\Music\Arde Bogotá\Cowboys de la A3 (2023)\01 - Los perros.flac")
    assert ("Arde Bogotá", "Los perros") in {(r.artist, r.title) for r in rs}


def _pair(artist, title, path):
    return Pair("x", "t", Expected(artist, title), path, True, "gold", "k", "test", readings_from_path(path))


def test_dj_scorer_same_title_other_artist_is_low():
    # SAARLOOS "Changes" vs Bowie's (changelog): title equal, artist folder differs
    p = _pair("SAARLOOS", "Changes", r"Music\David Bowie\Hunky Dory\02 Changes.mp3")
    assert dj.score(p) < 0.6


def test_dj_scorer_album_rip_is_high():
    p = _pair("The Cardigans", "My Favourite Game", r"Music\The Cardigans - Gran Turismo (1998)\08 - My Favourite Game.mp3")
    assert dj.score(p) > 0.9


def test_dj_scorer_extended_vs_plain_is_penalised():
    good = _pair("Bonafique, KADI (IL)", "Jazzmin", r"x\Bonafique, KADI (IL) - Jazzmin.mp3")
    ext = _pair("Bonafique, KADI (IL)", "Jazzmin", r"x\68. Bonafique, KADI (IL) - Jazzmin (Extended Mix).mp3")
    assert dj.score(ext) < dj.score(good)


def test_sldl_strict_title_on_word_boundary():
    assert sldl.contains_boundary("01 - My Song", "My Song", True)
    assert not sldl.contains_boundary("01 - My Songs", "My Song", True)
