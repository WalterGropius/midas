"""The pre-registered per-horizon random-walk test (PREREG-rw-horizon.md, issue #97).

Fits one width scale per horizon on a block that has been seen, then scores it once on a
block that did not exist when the scales were committed. The market rule, forecast moments,
loss and TimesFM forecasts are band_eval.py's, imported unchanged.

    python modal/eval/rw_horizon.py fit --fetch     # download the fitting block, write fit-cases.csv.gz and fit.json
    python modal/eval/rw_horizon.py fit             # the same fit from the committed fit-cases.csv.gz
    python modal/eval/rw_horizon.py evaluate        # once, from 2027-01-13 04:30 UTC

The 5-minute prices behind both blocks expire after about 60 days; the case files hold every
number the fit and the score need, so both can be checked after that.
"""

from __future__ import annotations

import csv
import datetime as dt
import gzip
import hashlib
import io
import json
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import band_eval as be  # noqa: E402

RESULTS = Path(__file__).resolve().parent / "results" / "rw-horizon"
LISTS = RESULTS.parent / "rw-calibration"
WORK = Path(__file__).resolve().parents[2] / "out" / "rw-horizon"  # git-ignored: raw downloads and forecasts

_utc = lambda *a: int(dt.datetime(*a, tzinfo=dt.timezone.utc).timestamp())  # noqa: E731
# #95's two windows, each with the markets #95 scored in it
FIT_WINDOWS = ((_utc(2026, 10, 27), _utc(2026, 11, 10), "markets-fit.txt"), (_utc(2026, 11, 10), _utc(2026, 11, 24), "markets-eval.txt"))
EVAL_WINDOW = (_utc(2026, 12, 30), _utc(2027, 1, 13))
RUN_FROM, RUN_UNTIL = _utc(2027, 1, 13, 4, 30), _utc(2027, 2, 27)

GRID = be.RWCAL_GRID
R1_K = 0.44
MIN_MOVED = 300
GUARD_ALL = 0.77
GUARD_MOVED = 0.10
COMPARISONS = (("P", "R0"), ("M", "R0"), ("T", "P"), ("H", "P"))
RESAMPLES = 10_000

# ───────────────────────────── case files ─────────────────────────────

BANDS = ("rw", "tfm")
COLUMNS = ["market", "event", "t", "last", *[f"y{h * 5}" for h in be.HORIZONS], *[f"{b}{h * 5}_{q}" for b in BANDS for h in be.HORIZONS for q in ("q10", "q50", "q90")]]


def case_rows(data: dict, tfm: np.ndarray | None = None) -> list[dict]:
    """One row per forecast moment: the last price, both outcomes, the walk's bands (and TimesFM's)."""
    grids = {m["id"]: be.grid(m) for m in data["markets"] if len(m["history"]) >= be.MIN_BARS}
    event = {m["id"]: m.get("event") or m["id"] for m in data["markets"]}
    rows = []
    for i, c in enumerate(be.cases(data)):
        ctx = be.context(grids, c, be.ENGINE_POINTS)
        rw = be.cm.random_walk_forecast(ctx, max(be.HORIZONS))
        row = {"market": c["market"], "event": event[c["market"]], "t": c["t"], "last": float(ctx[-1])}
        for h in be.HORIZONS:
            row[f"y{h * 5}"] = c["y"][h]
            for j, q in enumerate(("q10", "q50", "q90")):
                row[f"rw{h * 5}_{q}"] = rw[q][h - 1]
                if tfm is not None:
                    row[f"tfm{h * 5}_{q}"] = float(tfm[i, j, h - 1])
        rows.append(row)
    return rows


def write_cases(path: Path, rows: list[dict]) -> None:
    text = io.StringIO()
    w = csv.DictWriter(text, COLUMNS, restval="")
    w.writeheader()
    for r in rows:
        w.writerow({k: f"{v:.9g}" if isinstance(v, float) else v for k, v in r.items()})
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(gzip.compress(text.getvalue().encode(), mtime=0))


def read_cases(path: Path) -> dict:
    """Both horizons stacked: every array has one entry per (moment, horizon)."""
    rows = list(csv.DictReader(io.StringIO(gzip.decompress(path.read_bytes()).decode())))
    num = lambda k: np.array([float(r[k]) for r in rows])  # noqa: E731
    twice = lambda x: np.concatenate([x] * len(be.HORIZONS))  # noqa: E731
    band = lambda b: np.concatenate([np.column_stack([num(f"{b}{h * 5}_{q}") for q in ("q10", "q50", "q90")]) for h in be.HORIZONS])  # noqa: E731
    has_tfm = bool(rows) and rows[0][f"tfm{be.HORIZONS[0] * 5}_q50"] != ""
    return {
        "market": twice(np.array([r["market"] for r in rows])),
        "event": twice(np.array([r["event"] for r in rows])),
        "day": twice(np.array([int(r["t"]) // 86400 for r in rows])),
        "last": twice(num("last")),
        "h": np.repeat(be.HORIZONS, len(rows)),
        "y": np.concatenate([num(f"y{h * 5}") for h in be.HORIZONS]),
        "rw": band("rw"),
        "tfm": band("tfm") if has_tfm else None,
    }


def moved(d: dict) -> np.ndarray:
    return np.abs(d["y"] - d["last"]) > 1e-9


# ───────────────────────────── fit ─────────────────────────────


def fit_scales(d: dict) -> dict:
    fit: dict = {
        "moments": int(len(d["y"])), "markets": len(set(d["market"])), "events": len(set(d["event"])), "days": len(set(d["day"])),
        "P": {}, "M": {}, "R0": {}, "unchanged": {},
    }  # fmt: skip
    mv = moved(d)
    for h in be.HORIZONS:
        at = d["h"] == h
        name = str(h * 5)
        losses = np.array([be.band_loss(be._scaled(d["rw"][at], d["last"][at], k), d["y"][at]).mean() for k in GRID])
        k = float(GRID[int(np.argmin(losses))])  # argmin takes the first, so the smaller k on a tie
        r0 = float(be.band_loss(d["rw"][at], d["y"][at]).mean())
        fit["P"][name] = {"k": k, "identified": bool(GRID[0] < k < GRID[-1]), "diff_pct_vs_R0": 100 * (float(losses.min()) / r0 - 1)}
        s = at & mv
        n = int(s.sum())
        km = next((float(k) for k in GRID if np.mean(be._covers(be._scaled(d["rw"][s], d["last"][s], k), d["y"][s])) >= 0.8), None) if n >= MIN_MOVED else None
        fit["M"][name] = {"k": km, "fitted": bool(km is not None and GRID[0] < km < GRID[-1]), "moved": n}
        fit["R0"][name] = {"coverage": float(np.mean(be._covers(d["rw"][at], d["y"][at]))), "coverage_moved": float(np.mean(be._covers(d["rw"][s], d["y"][s]))) if n else None}
        fit["unchanged"][name] = float(1 - mv[at].mean())
    return fit


def fetch_fit() -> list[dict]:
    """The fitting block's cases. The markets were all open during it, so they are treated as open."""
    rows: list[dict] = []
    for start, end, file in FIT_WINDOWS:
        ids = [line.split("\t")[0] for line in (LISTS / file).read_text().splitlines() if line.strip()]
        meta: dict[str, dict] = {}
        for i in range(0, len(ids), 50):
            for closed in ("false", "true"):  # a condition_ids lookup returns open markets unless asked
                q = "&".join(f"condition_ids={x}" for x in ids[i : i + 50])
                meta |= {m["conditionId"]: m for m in be._get(f"{be.GAMMA}/markets?{q}&closed={closed}&limit=100")}
        be.START, be.END = start, end
        with ThreadPoolExecutor(8) as ex:
            tapes = list(ex.map(lambda i: be._history(json.loads(meta[i]["clobTokenIds"])[0]) if i in meta else [], ids))
        markets = [
            {"id": i, "closed": False, "event": next((str(e["id"]) for e in meta[i].get("events") or [] if e.get("id")), None), "history": tape}
            for i, tape in zip(ids, tapes) if tape
        ]  # fmt: skip
        got = case_rows({"start": start, "end": end, "markets": markets})
        print(f"{file}: {len(ids)} markets listed, {len(ids) - len(markets)} no longer served, {len(got)} moments", file=sys.stderr)
        rows += got
    return rows


# ───────────────────────────── evaluation ─────────────────────────────


def bands_of(d: dict, fit: dict) -> dict[str, np.ndarray]:
    """Every candidate that can be drawn: a scale that was not fitted leaves its candidate out."""
    k_of = lambda f: np.array([f[str(h * 5)]["k"] for h in d["h"]], dtype=float)  # noqa: E731
    out = {"R0": d["rw"], "R1": be._scaled(d["rw"], d["last"], R1_K), "P": be._scaled(d["rw"], d["last"], k_of(fit["P"]))}
    if all(c["fitted"] for c in fit["M"].values()):
        out["M"] = be._scaled(d["rw"], d["last"], k_of(fit["M"]))
    if d["tfm"] is not None:
        lt = be.cm.logit(d["tfm"])
        out["T"] = d["tfm"]
        out["H"] = be.cm.sigmoid(lt - lt[:, 1:2] + be.cm.logit(d["last"])[:, None])
    return {name: np.sort(np.clip(q, 0.0, 1.0), axis=1) for name, q in out.items()}


def evaluate(d: dict, fit: dict, resamples: int = RESAMPLES) -> dict:
    y, ev, mv = d["y"], d["event"], moved(d)
    bands = bands_of(d, fit)
    share = lambda q, s: float(np.mean(be._covers(q[s], y[s]))) if s.any() else None  # noqa: E731
    res: dict = {
        "n": int(len(y)), "markets": len(set(d["market"])), "events": len(set(ev)), "days": len(set(d["day"])),
        "unchanged": {str(h * 5): float(1 - mv[d["h"] == h].mean()) for h in be.HORIZONS},
        "candidates": {
            name: {
                "loss": float(be.band_loss(q, y).mean()),
                **{f"half_width_{h * 5}": float(np.mean((q[:, 2] - q[:, 0])[d["h"] == h]) / 2) for h in be.HORIZONS},
                **{f"coverage_{h * 5}": share(q, d["h"] == h) for h in be.HORIZONS},
                **{f"coverage_moved_{h * 5}": share(q, (d["h"] == h) & mv) for h in be.HORIZONS},
            }
            for name, q in bands.items()
        },
    }  # fmt: skip
    enough = res["n"] >= 200 and res["events"] >= 8 and res["days"] >= 5

    def one(a: str, b: str) -> dict | None:
        if a not in bands or b not in bands:
            return None
        base = float(be.band_loss(bands[b], y).mean())
        diff = 100 * (be.band_loss(bands[a], y) - be.band_loss(bands[b], y)) / base
        means = be.cluster_means(diff, ev, resamples)
        return {
            "diff_pct": float(diff.mean()),
            "p_two_sided": float(max(1 / resamples, min(1.0, 2 * min(np.mean(means >= 0), np.mean(means <= 0))))),
            "event_95_pct": be.cluster_interval(diff, ev, resamples), "market_95_pct": be.cluster_interval(diff, d["market"], resamples),
            "day_95_pct": be.cluster_interval(diff, d["day"], resamples, seed=12), "_diff": diff,
        }  # fmt: skip

    planned = {f"{a} vs {b}": one(a, b) for a, b in COMPARISONS}
    alive = enough
    order = sorted(planned, key=lambda k: planned[k]["p_two_sided"] if planned[k] else 2.0)
    for i, name in enumerate(order):
        r = planned[name]
        if r is None:  # stays in the family as a failure
            planned[name], alive = {"not_run": True, "passes": False}, False
            continue
        r["holm_level"] = 1 - 0.05 / (len(order) - i)
        r["holm_pct"] = be.cluster_interval(r.pop("_diff"), ev, resamples, level=r["holm_level"])
        r["passes"] = alive = bool(alive and r["holm_pct"][1] < 0)
    ref = one("P", "R1")
    ref.pop("_diff")
    res["comparisons"], res["reference"] = planned, {"P vs R1": ref}

    p, r0 = res["candidates"]["P"], res["candidates"]["R0"]
    res["rule"] = {
        "a_holm_below_zero": planned["P vs R0"]["passes"],
        "b_coverage_all": all(p[f"coverage_{h * 5}"] >= GUARD_ALL for h in be.HORIZONS),
        "c_coverage_moved": all(p[f"coverage_moved_{h * 5}"] is not None and p[f"coverage_moved_{h * 5}"] >= r0[f"coverage_moved_{h * 5}"] - GUARD_MOVED for h in be.HORIZONS),
        "d_identified": all(c["identified"] for c in fit["P"].values()),
    }  # fmt: skip
    res["verdict"] = "not run: under 200 moments, 8 events or 5 days" if not enough else "passed" if all(res["rule"].values()) else "failed"
    return res


def markdown(res: dict) -> str:
    iv = lambda x: f"[{x[0]:+.1f}%, {x[1]:+.1f}%]"  # noqa: E731
    pc = lambda x: "-" if x is None else f"{100 * x:.1f}%"  # noqa: E731
    out = [
        "# A random-walk scale per horizon: result", "",
        f"Verdict by the rule in `PREREG-rw-horizon.md`: **{res['verdict']}**.", "",
        f"Evaluation block 2026-12-30 to 2027-01-13 UTC, run {res['run_at']}. n = {res['n']:,} scored moments, {res['markets']} markets, "
        f"{res['events']} events, {res['days']} days. Unchanged prices: {pc(res['unchanged']['30'])} at 30 minutes, {pc(res['unchanged']['120'])} at 120.",
        f"Scales: `fit.json` sha256 `{res['fit_sha256'][:16]}`, last committed {res['fit_committed_at']}.", "",
        *[f"- {k}: {'met' if v else 'not met'}" for k, v in res["rule"].items()], "",
        "| candidate | pinball loss | half-width, points, 30 / 120 min | coverage, all, 30 / 120 | coverage, moved, 30 / 120 |", "|---|---|---|---|---|",
    ]  # fmt: skip
    for name, c in res["candidates"].items():
        out.append(f"| {name} | {c['loss']:.5f} | {100 * c['half_width_30']:.2f} / {100 * c['half_width_120']:.2f} | {pc(c['coverage_30'])} / {pc(c['coverage_120'])} | {pc(c['coverage_moved_30'])} / {pc(c['coverage_moved_120'])} |")
    out += ["", "| comparison | pinball loss | Holm interval, by event | 95% by event | 95% by market | 95% by day | passes |", "|---|---|---|---|---|---|---|"]
    for name, r in {**res["comparisons"], **{f"{k} (reference)": v for k, v in res["reference"].items()}}.items():
        if r.get("not_run"):
            out.append(f"| {name} | not run | | | | | no |")
            continue
        holm = f"{iv(r['holm_pct'])} at {100 * r['holm_level']:.2f}%" if "holm_pct" in r else "-"
        out.append(f"| {name} | {r['diff_pct']:+.1f}% | {holm} | {iv(r['event_95_pct'])} | {iv(r['market_95_pct'])} | {iv(r['day_95_pct'])} | {('yes' if r['passes'] else 'no') if 'passes' in r else '-'} |")
    return "\n".join(out) + "\n"


def refusal(now: float, result: Path) -> str | None:
    """Why the evaluation may not run, or None. It runs once, inside its window."""
    if result.exists():
        return f"{result} exists: this block has been scored, and the pre-registration allows one look."
    if now < RUN_FROM:
        return f"too early: the evaluation block is complete at {be._iso(RUN_FROM)}."
    if now >= RUN_UNTIL:
        return f"too late: 5-minute prices of the block expire from {be._iso(RUN_UNTIL)}; report the test as not run."
    return None


def run_evaluation(with_timesfm: bool) -> None:
    why = refusal(time.time(), RESULTS / "result.json")
    if why:
        sys.exit(f"refused: {why}")
    if with_timesfm:
        try:
            import timesfm  # noqa: F401
        except ImportError:
            sys.exit("refused: timesfm is not installed (modal/requirements.txt). --without-timesfm records T and H as not run, for good.")
    fit_text = (RESULTS / "fit.json").read_text()
    WORK.mkdir(parents=True, exist_ok=True)
    raw = WORK / "data.json"
    if not raw.exists():  # a run that broke off keeps its sample instead of drawing a new one
        be.START, be.END = EVAL_WINDOW
        be.fetch(str(WORK / "data.part"))
        (WORK / "data.part").rename(raw)
    be.START, be.END = EVAL_WINDOW
    data = json.loads(raw.read_text())
    tfm = None
    if with_timesfm:
        done = WORK / f"ctx2048-n{be.PER_MARKET}.npy"
        if not done.exists():
            be.run(data, WORK, ["ctx2048"], be.PER_MARKET)
        tfm = np.load(done)
    RESULTS.mkdir(parents=True, exist_ok=True)
    write_cases(RESULTS / "eval-cases.csv.gz", case_rows(data, tfm))
    res = evaluate(read_cases(RESULTS / "eval-cases.csv.gz"), json.loads(fit_text))
    committed = subprocess.run(["git", "log", "-1", "--format=%cI", "--", str(RESULTS / "fit.json")], capture_output=True, text=True, cwd=RESULTS).stdout.strip()
    res |= {"run_at": be._iso(int(time.time())), "fit_sha256": hashlib.sha256(fit_text.encode()).hexdigest(), "fit_committed_at": committed or "unknown"}
    (RESULTS / "RESULT.md").write_text(markdown(res))
    (RESULTS / "result.json").write_text(json.dumps(res, indent=1) + "\n")
    print(markdown(res))


if __name__ == "__main__":
    cmd, flags = (sys.argv[1] if len(sys.argv) > 1 else ""), sys.argv[2:]
    if cmd == "fit":
        if "--fetch" in flags:
            write_cases(RESULTS / "fit-cases.csv.gz", fetch_fit())
        fit = fit_scales(read_cases(RESULTS / "fit-cases.csv.gz"))
        (RESULTS / "fit.json").write_text(json.dumps(fit, indent=1) + "\n")
        print(json.dumps(fit, indent=1))
    elif cmd == "evaluate":
        run_evaluation("--without-timesfm" not in flags)
    else:
        sys.exit(__doc__)
