"""Load the stage-1 evaluation corpus: (expected Spotify track, Soulseek path, verdict).

Sources (all read-only, inside crate-sync):
- data/backtest/<snapshot>/truth.jsonl + tracks.jsonl  (bg88 backtest truth)
- src/matching/__tests__/fixtures/labels.json          (pairs that carry a `path`)

Stage 1 sees ONLY the remote path: no tags, no duration, no bitrate.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

CRATE_SYNC = Path(__file__).resolve().parents[2]
BACKTEST = CRATE_SYNC / "data" / "backtest"
FIXTURES = CRATE_SYNC / "src" / "matching" / "__tests__" / "fixtures"

# `score` rejections are the current matcher's own verdicts (circular for the
# baseline) and include clear label noise, e.g. "Ladytron - Seventeen (Soulwax
# Remix).flac" marked bad for "Ladytron - Seventeen (Soulwax Remix)".
MAIN_KINDS_EXCLUDED = {"score"}


@dataclass(frozen=True)
class Expected:
    artist: str  # Spotify-style "A, B, C"
    title: str

    @property
    def artists(self) -> list[str]:
        return [a.strip() for a in self.artist.split(",") if a.strip()] or [self.artist]


@dataclass(frozen=True)
class Reading:
    """One interpretation of a path, mirroring crate-sync's TrackInfo candidates."""

    artist: str
    title: str
    album: str = ""


@dataclass
class Pair:
    id: str
    track_id: str
    expected: Expected
    path: str
    good: bool
    tier: str
    kind: str
    split: str  # "tune" | "test"
    readings: list[Reading] = field(default_factory=list)

    @property
    def raw_text(self) -> str:
        """Plain text for the 'no rules' library scorers: last 3 path segments."""
        segs = split_remote_path(self.path)
        if segs:
            segs[-1] = strip_ext(segs[-1])
        return " - ".join(segs[-3:])


# ---------------------------------------------------------------------------
# Path reading: faithful port of crate-sync src/matching/filename-candidates.ts
# so every structured scorer sees exactly the readings production sees.
# ---------------------------------------------------------------------------

def split_remote_path(path: str) -> list[str]:
    path = re.sub(r"^@@[^\\/]+[\\/]", "", path)
    return [s for s in re.split(r"[\\/]+", path) if s]


def strip_ext(name: str) -> str:
    """node:path basename(x, extname(x)) semantics: cut at the last dot unless leading."""
    i = name.rfind(".")
    return name[:i] if i > 0 else name


def strip_track_number(base: str) -> str:
    punctuated = re.sub(r"^\d{1,3}\s*[-._]+\s*", "", base).strip()
    if punctuated and punctuated != base:
        return punctuated
    leading_zero = re.sub(r"^0\d{1,2}\s+", "", base).strip()
    if leading_zero and leading_zero != base:
        return leading_zero
    return base


def readings_from_path(path: str) -> list[Reading]:
    segs = split_remote_path(path)
    last = segs[-1] if segs else path
    base = strip_ext(last)

    out: list[Reading] = []
    seen: set[tuple[str, str, str]] = set()

    def push(artist: str, title: str, album: str = "") -> None:
        title, artist = title.strip(), artist.strip()
        if not title:
            return
        key = (artist, title, album)
        if key in seen:
            return
        seen.add(key)
        out.append(Reading(artist, title, album))

    stripped = strip_track_number(base)
    bases = [stripped, base] if stripped != base else [base]
    artist_in_basename = stripped.find(" - ") > 0
    for b in bases:
        i = b.find(" - ")
        if i > 0:
            push(b[:i], b[i + 3 :])

    if not artist_in_basename:
        parent = segs[-2] if len(segs) >= 2 else None
        grandparent = segs[-3] if len(segs) >= 3 else None
        for b in bases:
            if grandparent and parent:
                push(grandparent, b, parent)
            if parent:
                j = parent.find(" - ")
                if j > 0:
                    push(parent[:j], b, parent[j + 3 :])
                push(parent, b)
            push("", b)
    return out


# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------

def _split(track_id: str) -> str:
    return "tune" if int(hashlib.md5(track_id.encode()).hexdigest(), 16) % 2 == 0 else "test"


def latest_snapshot() -> Path:
    snaps = sorted(p for p in BACKTEST.iterdir() if p.is_dir())
    if not snaps:
        raise SystemExit(f"no backtest snapshot under {BACKTEST}")
    return snaps[-1]


def load_backtest(snapshot: Path | None = None) -> list[Pair]:
    snap = snapshot or latest_snapshot()
    tracks = {}
    with open(snap / "tracks.jsonl") as f:
        for line in f:
            t = json.loads(line)
            tracks[t["id"]] = t
    pairs: list[Pair] = []
    with open(snap / "truth.jsonl") as f:
        for n, line in enumerate(f):
            row = json.loads(line)
            t = tracks.get(row["trackId"])
            if not t:
                continue
            _user, _, path = row["fileKey"].partition(":")
            pairs.append(
                Pair(
                    id=f"bt-{n}",
                    track_id=row["trackId"],
                    expected=Expected(t.get("artist") or "", t.get("title") or ""),
                    path=path,
                    good=row["verdict"] == "good",
                    tier=row["tier"],
                    kind=row["kind"],
                    split=_split(row["trackId"]),
                    readings=readings_from_path(path),
                )
            )
    return pairs


def load_fixture_pairs() -> list[Pair]:
    """labels.json rows whose candidate carries a Soulseek `path` (extra test set)."""
    data = json.loads((FIXTURES / "labels.json").read_text())
    pairs: list[Pair] = []
    for row in data["labels"]:
        cand = json.loads(row["candidate"])
        if "path" not in cand:
            continue
        exp = json.loads(row["expected"])
        path = cand["path"]  # no "username:" prefix in fixtures
        pairs.append(
            Pair(
                id=f"fx-{row['id']}",
                track_id=row["id"],
                expected=Expected(exp.get("artist") or "", exp.get("title") or ""),
                path=path,
                good=row["label"] == "confirmed_good",
                tier="fixture",
                kind=row["context"],
                split="test",
                readings=readings_from_path(path),
            )
        )
    return pairs


def main_set(pairs: list[Pair]) -> list[Pair]:
    return [p for p in pairs if p.tier in ("gold", "silver") and p.kind not in MAIN_KINDS_EXCLUDED]
