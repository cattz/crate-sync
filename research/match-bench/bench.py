"""Stage-1 bench: score every (expected track, Soulseek path) pair with each
scorer and report how well it separates good files from bad ones.

  uv run python bench.py            # all scorers + baseline (needs pnpm/tsx)
  uv run python bench.py --no-baseline

Outputs in results/: summary.md (committed), scores.csv, errors-*.csv (ignored).
"""

from __future__ import annotations

import argparse
import csv
import json
import subprocess
import time
from collections import defaultdict
from pathlib import Path

import numpy as np

from corpus import CRATE_SYNC, Pair, load_backtest, load_fixture_pairs, main_set
from corpus import split_remote_path, strip_ext
from djparse import parse_title
from scorers import SCORERS

HERE = Path(__file__).resolve().parent
RESULTS = HERE / "results"
BASELINE = "0-crate-sync-baseline"
# 0.99 is unreachable at stage 1: `duration` rejections are the same song in
# another cut and usually look identical by filename.
PRECISION_TARGET = 0.95


# ---------------------------------------------------------------------------
# Metrics
# ---------------------------------------------------------------------------

def average_precision(s: np.ndarray, y: np.ndarray) -> float:
    if y.sum() == 0:
        return float("nan")
    order = np.argsort(-s, kind="stable")
    s, y = s[order], y[order]
    tp = np.cumsum(y)
    fp = np.cumsum(1 - y)
    last = np.r_[np.where(np.diff(s) != 0)[0], len(s) - 1]  # end of each tie group
    precision = tp[last] / (tp[last] + fp[last])
    recall = tp[last] / y.sum()
    return float(np.sum(np.diff(np.r_[0.0, recall]) * precision))


def prf(s: np.ndarray, y: np.ndarray, t: float) -> tuple[float, float, float]:
    pred = s >= t
    tp = float((pred & (y == 1)).sum())
    p = tp / pred.sum() if pred.sum() else 1.0
    r = tp / y.sum() if y.sum() else float("nan")
    f = 2 * p * r / (p + r) if p + r else 0.0
    return p, r, f


def best_f1_threshold(s: np.ndarray, y: np.ndarray) -> float:
    best_t, best_f = 1.0, -1.0
    for t in np.unique(s):
        f = prf(s, y, t)[2]
        if f > best_f:
            best_t, best_f = float(t), f
    return best_t


def precision_threshold(s: np.ndarray, y: np.ndarray, target: float) -> float:
    """Lowest threshold whose precision on (s, y) is >= target (max recall)."""
    ok = [float(t) for t in np.unique(s) if (s >= t).sum() and prf(s, y, t)[0] >= target]
    return min(ok) if ok else float("inf")


def top1(pairs: list[Pair], scores: dict[str, float]) -> tuple[float, int]:
    by_track: dict[str, list[Pair]] = defaultdict(list)
    for p in pairs:
        by_track[p.track_id].append(p)
    wins, n = 0.0, 0
    for ps in by_track.values():
        goods = [scores[p.id] for p in ps if p.good]
        bads = [scores[p.id] for p in ps if not p.good]
        if not goods or not bads:
            continue
        n += 1
        g, b = max(goods), max(bads)
        wins += 1.0 if g > b else 0.5 if g == b else 0.0
    return (wins / n if n else float("nan")), n


# ---------------------------------------------------------------------------
# Baseline (crate-sync production scoring, via tsx)
# ---------------------------------------------------------------------------

def run_baseline(pairs: list[Pair]) -> dict[str, float]:
    RESULTS.mkdir(exist_ok=True)
    pj, out = RESULTS / "pairs.jsonl", RESULTS / "baseline.csv"
    with open(pj, "w") as f:
        for p in pairs:
            f.write(json.dumps({"id": p.id, "artist": p.expected.artist,
                                "title": p.expected.title, "path": p.path}) + "\n")
    t0 = time.perf_counter()
    subprocess.run(["pnpm", "exec", "tsx", str(HERE / "baseline_dump.mts"), str(pj), str(out)],
                   cwd=CRATE_SYNC, check=True)
    elapsed = time.perf_counter() - t0
    with open(out) as f:
        scores = {r["id"]: float(r["score"]) for r in csv.DictReader(f)}
    scores["__elapsed__"] = elapsed
    return scores


# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------

def basename_version(p: Pair) -> str:
    segs = split_remote_path(p.path)
    return parse_title(strip_ext(segs[-1]) if segs else p.path).version


def write_errors(name: str, test: list[Pair], scores: dict[str, float]) -> None:
    fps = sorted((p for p in test if not p.good), key=lambda p: -scores[p.id])[:50]
    fns = sorted((p for p in test if p.good), key=lambda p: scores[p.id])[:50]
    with open(RESULTS / f"errors-{name}.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["type", "score", "kind", "expected", "path", "exp_version", "file_version", "version_confusion"])
        for typ, rows in (("FP", fps), ("FN", fns)):
            for p in rows:
                ev, fv = parse_title(p.expected.title).version, basename_version(p)
                w.writerow([typ, f"{scores[p.id]:.3f}", p.kind,
                            f"{p.expected.artist} - {p.expected.title}", p.path, ev, fv,
                            "yes" if ev != fv else ""])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-baseline", action="store_true")
    ap.add_argument("--only", help="comma-separated scorer names (prefix match)")
    args = ap.parse_args()

    bt = load_backtest()
    fx = load_fixture_pairs()
    everything = bt + fx
    main_pairs = main_set(bt)
    tune = [p for p in main_pairs if p.split == "tune"]
    test = [p for p in main_pairs if p.split == "test"]
    # identity only: drop `duration` rejections (same song, other cut), which a
    # filename usually cannot reveal; stage 2 handles them with tags/duration
    test_identity = [p for p in test if p.kind != "duration"]
    bronze = [p for p in bt if p.tier == "bronze"]
    score_kind = [p for p in bt if p.kind == "score" and p.tier != "bronze"]

    scorers = dict(SCORERS)
    if args.only:
        pre = args.only.split(",")
        scorers = {k: v for k, v in scorers.items() if any(k.startswith(x) for x in pre)}

    all_scores: dict[str, dict[str, float]] = {}
    runtime: dict[str, float] = {}
    if not args.no_baseline:
        b = run_baseline(everything)
        runtime[BASELINE] = b.pop("__elapsed__") / len(everything) * 10_000
        all_scores[BASELINE] = b
    for name, fn in scorers.items():
        t0 = time.perf_counter()
        all_scores[name] = {p.id: float(fn(p)) for p in everything}
        runtime[name] = (time.perf_counter() - t0) / len(everything) * 10_000
        print(f"{name}: {runtime[name]:.1f}s / 10k pairs")

    RESULTS.mkdir(exist_ok=True)
    with open(RESULTS / "scores.csv", "w", newline="") as f:
        w = csv.writer(f)
        names = list(all_scores)
        w.writerow(["id", "good", "tier", "kind", "split"] + names)
        for p in everything:
            w.writerow([p.id, int(p.good), p.tier, p.kind, p.split] + [f"{all_scores[n][p.id]:.4f}" for n in names])

    def arr(ps, n):
        return (np.array([all_scores[n][p.id] for p in ps]), np.array([int(p.good) for p in ps]))

    rows, kind_rows, extra_rows = [], [], []
    kinds = sorted({p.kind for p in test})
    for n in all_scores:
        st, yt = arr(tune, n)
        se, ye = arr(test, n)
        t_f1 = best_f1_threshold(st, yt)
        t_p99 = precision_threshold(st, yt, PRECISION_TARGET)
        p1, r1, f1 = prf(se, ye, t_f1)
        p99, r99, _ = prf(se, ye, t_p99)
        t1, n1 = top1(main_pairs, all_scores[n])
        sid, yid = arr(test_identity, n)
        rows.append((n, average_precision(se, ye), average_precision(sid, yid), f1, p1, r1, t_f1,
                     r99, p99, t_p99, t1, n1, runtime[n]))
        # acceptance rate per kind at the F1 threshold (test half)
        acc = {}
        for k in kinds:
            ks = np.array([all_scores[n][p.id] for p in test if p.kind == k])
            acc[k] = (float((ks >= t_f1).mean()), len(ks))
        kind_rows.append((n, acc))
        # extra sets, F1 threshold from tune
        sf, _ = arr(fx, n)  # fixtures with a path are all false positives
        sb, yb = arr(bronze, n)
        ss, _ = arr(score_kind, n)
        extra_rows.append((n, float((sf >= t_f1).mean()), average_precision(sb, yb),
                           float((ss >= t_f1).mean())))
        write_errors(n, test, all_scores[n])

    rows.sort(key=lambda r: -r[1])
    order = [r[0] for r in rows]
    n_good_t, n_bad_t = sum(p.good for p in test), sum(not p.good for p in test)
    n_good_u, n_bad_u = sum(p.good for p in tune), sum(not p.good for p in tune)
    lines = [
        "# Stage-1 bench results (filename only)",
        "",
        "Generated by `uv run python bench.py`. Do not edit by hand.",
        "",
        f"- Main set: backtest gold+silver minus `kind=score`. Tune half {n_good_u} good / {n_bad_u} bad, "
        f"test half {n_good_t} good / {n_bad_t} bad (split by track id).",
        "- Thresholds are chosen on the tune half and applied to the test half.",
        "- AP = average precision (area under the precision-recall curve) on the test half. "
        "AP id = same, without `duration` rejections (same song, other cut: identity only).",
        f"- R @ P≥{PRECISION_TARGET}: recall on test at the lowest tune threshold reaching that precision on tune.",
        "- Top-1 = share of tracks (both halves) with a good and a bad file where the good one scores highest; ties count half.",
        "",
        "## Main set, test half",
        "",
        f"| Scorer | AP | AP id | F1 | P | R | thr F1 | R @ P≥{PRECISION_TARGET} | P there | thr | Top-1 | n tracks |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    # runtime is printed per scorer above, not written: summary.md stays deterministic
    for n, apv, apid, f1, p1, r1, t, r99, p99, t99, t1, n1, _rt in rows:
        lines.append(f"| {n} | {apv:.3f} | {apid:.3f} | {f1:.3f} | {p1:.3f} | {r1:.3f} | {t:.2f} | {r99:.3f} | "
                     f"{p99:.3f} | {t99:.2f} | {t1:.3f} | {n1} |")
    lines += ["", "## Accepted share per truth kind at the F1 threshold (test half)", "",
              "Good kinds should be near 1, bad kinds near 0.", "",
              "| Scorer | " + " | ".join(f"{k} (n={dict(kind_rows[0][1])[k][1]})" for k in kinds) + " |",
              "|---|" + "---|" * len(kinds)]
    kr = dict(kind_rows)
    for n in order:
        lines.append(f"| {n} | " + " | ".join(f"{kr[n][k][0]:.3f}" for k in kinds) + " |")
    er = {r[0]: r for r in extra_rows}
    lines += ["", "## Other sets", "",
              f"- fixtures: `labels.json` rows with a path ({len(fx)}, all false positives the matcher once "
              "accepted): share still accepted at the F1 threshold, lower is better.",
              f"- bronze: circular verdicts ({sum(p.good for p in bronze)} good / {sum(not p.good for p in bronze)} bad), AP only.",
              f"- `kind=score` silver ({len(score_kind)}, all labelled bad, noisy): share accepted.", "",
              "| Scorer | fixtures accepted | bronze AP | score-kind accepted |",
              "|---|---|---|---|"]
    for n in order:
        _, fa, b, s = er[n]
        lines.append(f"| {n} | {fa:.3f} | {b:.3f} | {s:.3f} |")
    (RESULTS / "summary.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
