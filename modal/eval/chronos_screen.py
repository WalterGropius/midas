"""Chronos-3 beside TimesFM and the random walk on the same moments (scripts/sota/PREREG-adaptive-band.md, part B).

    python modal/eval/chronos_screen.py run out/chronos     # fetch, forecast on this machine (slow on CPU)
    python modal/eval/chronos_screen.py report out/chronos  # score and write results/chronos3-screen.json

A small screen, not a verdict: a forecaster earns the gate only from live `path_band` rows.
"""

from __future__ import annotations

import datetime as dt
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import band_eval as be  # noqa: E402

END = int(dt.datetime(2026, 12, 29, tzinfo=dt.timezone.utc).timestamp())
START = END - 14 * 86400
MARKETS, MOMENTS = 60, 10
MODELS = {"Chronos-3": "chronos3", "TimesFM": "shipped"}
RESAMPLES = 10_000


def sample(data: dict) -> dict:
    """Evenly spaced markets among those with a moment to score."""
    usable = {c["market"] for c in be.cases(data, MOMENTS)}
    ms = [m for m in data["markets"] if m["id"] in usable]
    if len(ms) > MARKETS:
        ms = [ms[round(j * (len(ms) - 1) / (MARKETS - 1))] for j in range(MARKETS)]
    return {**data, "markets": ms}


def score(data: dict, out: Path) -> dict:
    tag = f"n{MOMENTS}"
    cs = json.loads((out / f"cases-{tag}.json").read_text())
    event = {m["id"]: m.get("event") or m["id"] for m in data["markets"]}
    grids = {m["id"]: be.grid(m) for m in data["markets"]}
    last = np.array([grids[c["market"]][1][c["k"]] for c in cs])
    n = len(be.HORIZONS)
    twice = lambda x: np.concatenate([x] * n)  # noqa: E731
    at = lambda q: np.concatenate([q[:, :, h - 1] for h in be.HORIZONS])  # noqa: E731
    y = np.concatenate([np.array([c["y"][str(h)] for c in cs], dtype=float) for h in be.HORIZONS])
    hz, last2 = np.repeat(be.HORIZONS, len(cs)), twice(last)
    ev, day = twice(np.array([event[c["market"]] for c in cs])), twice(np.array([c["t"] // 86400 for c in cs]))
    bands = {"walk": at(np.load(out / f"rw-{tag}.npy"))}
    for name, config in MODELS.items():
        q = bands[name] = at(np.load(out / f"{config}-{tag}.npy"))
        lq = be.cm.logit(q)
        bands[f"{name}, centred"] = be.cm.sigmoid(lq - lq[:, 1:2] + be.cm.logit(last2)[:, None])
    moved = np.abs(y - last2) > 1e-9
    res: dict = {"window": [be._iso(START), be._iso(END)], "n": len(y), "markets": len({c["market"] for c in cs}), "events": len(set(ev)), "days": len(set(day)), "moved": int(moved.sum()), "bands": {}, "differences_pct": {}}
    for name, q in bands.items():
        cov = be._covers(np.sort(q, axis=1), y)
        res["bands"][name] = {
            "loss": float(be.band_loss(q, y).mean()), "half_width": float(np.mean(q[:, 2] - q[:, 0]) / 2),
            **{f"coverage_{h * 5}": float(cov[hz == h].mean()) for h in be.HORIZONS}, "coverage_moved": float(cov[moved].mean()),
        }  # fmt: skip
    for a, b in (("Chronos-3", "walk"), ("Chronos-3", "TimesFM"), ("TimesFM", "walk"), ("Chronos-3, centred", "walk"), ("TimesFM, centred", "walk")):
        base = be.band_loss(bands[b], y).mean()
        d = 100 * (be.band_loss(bands[a], y) - be.band_loss(bands[b], y)) / base
        (a0, a1), (b0, b1) = be.cluster_interval(d, ev, RESAMPLES), be.cluster_interval(d, day, RESAMPLES, seed=12)
        res["differences_pct"][f"{a} vs {b}"] = {"diff": float(d.mean()), "low": min(a0, b0), "high": max(a1, b1)}
    return res


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("run", "report"):
        sys.exit(__doc__)
    out = Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    be.START, be.END = START, END
    if sys.argv[1] == "run":
        be.fetch(str(out / "all.json"))
        data = sample(json.loads((out / "all.json").read_text()))
        (out / "data.json").write_text(json.dumps(data))
        be.run(data, out, list(MODELS.values())[::-1], MOMENTS)
    else:
        res = score(json.loads((out / "data.json").read_text()), out)
        (be.Path(__file__).resolve().parent / "results" / "chronos3-screen.json").write_text(json.dumps(res, indent=1) + "\n")
        print(json.dumps(res, indent=1))
