"""Offline audit of TimesFM's bands against the random walk on real Polymarket prices.

P09 decided the trade gate's band from a run whose script was never committed, so nobody
could check it. This is that run, repeatable: the forecasts come from this repo's own
``TimesFMRuntime`` (the code Modal runs), the baseline from ``core_math.random_walk_forecast``
(the twin of packages/core/src/forecast-local.ts), and the score is the one in
packages/core/src/pathscore.ts (mean pinball loss of q10/q50/q90, paired, 95% interval =
the wider of resampling markets and resampling days).

    python modal/eval/band_eval.py fetch data.json            # 5-minute history, fixed window
    python modal/eval/band_eval.py run data.json out/ shipped ctx2048 ...
    python modal/eval/band_eval.py report data.json out/
    python modal/eval/band_eval.py extras data.json out/     # exploratory
    python modal/eval/band_eval.py leads data.json out/      # PREREG-leads.md, on a fresh window
    python modal/eval/band_eval.py rwcal-fit fit.json out/   # PREREG-rw-calibration.md: fit the scales
    python modal/eval/band_eval.py rwcal eval.json out/ fit-scales.json   # ... and score them on another block

BAND_WINDOW=start,end (unix seconds) moves the window; the default is the audit's.

Point-in-time: a forecast made at grid point k sees prices[..k] only and is scored on
prices[k + h]. Nothing is fitted on the scored data, by either forecaster.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import core_math as cm  # noqa: E402

GAMMA = "https://gamma-api.polymarket.com"
DATA = "https://data-api.polymarket.com"
# 2026-12-08T00:00:00Z to 2026-12-21T20:00:00Z, fixed before any result was seen
START, END = (int(x) for x in os.environ.get("BAND_WINDOW", "1796688000,1797883200").split(","))
STEP = 300
HORIZONS = (6, 24)  # 30 and 120 minutes, the two the engine samples into path_band
SWEEP = (1, 3, 6, 12, 24, 48)  # exploratory horizon sweep (5 min .. 4 h)
ENGINE_POINTS = 512  # intel/forecast.ts: resample(..., 512)
MIN_BARS = 576  # two days of real 5-minute prices: leaves out markets that live for minutes
MIN_CONTEXT = 128
MAX_STALE = 2  # grid steps; a price older than 10 minutes is a hole (forecast.ts MAX_GAP_MS)
PER_MARKET = 14  # P09 scored 3,388 moments on 242 markets = 14 per market

# name -> (checkpoint, space, points of history given to the model, compiled max_context)
CONFIGS: dict[str, tuple[str, str, int, int]] = {
    # What Modal runs today. The service compiles for 2,048 points and masks the padding; the
    # forecasts are the same to 1e-6 when compiled for 512, which is four times cheaper on CPU.
    "shipped": ("google/timesfm-2.5-200m-pytorch", "logit", 512, 512),
    "ctx2048": ("google/timesfm-2.5-200m-pytorch", "logit", 2048, 2048),  # a week of history instead of two days
    "raw": ("google/timesfm-2.5-200m-pytorch", "raw", 512, 512),  # prices as they are, no log-odds
    "chronos3": ("amazon/chronos-3-base", "logit", 512, 512),  # Apache-2.0, scripts/sota/PREREG-adaptive-band.md
    "v3": ("google/timesfm-3.0-pytorch", "logit", 512, 512),  # newest weights; non-commercial licence
}


# ───────────────────────────── data ─────────────────────────────


def _get(url: str, tries: int = 4):
    for k in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "band-eval/1.0", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except Exception:
            if k == tries - 1:
                raise
            time.sleep(1.5 * (k + 1))


def _is_game(m: dict) -> bool:
    return bool(m.get("sportsMarketType") or m.get("gameStartTime") or "sports" in str(m.get("feeType", "")))


def _listing(closed: bool) -> list[dict]:
    out: list[dict] = []
    for page in range(12):  # Gamma serves 100 rows a page whatever limit says
        q = f"closed={'true' if closed else 'false'}&order=volume24hr&ascending=false&limit=100&offset={page * 100}"
        # closed: an end date from 4 days into the window to 4 hours after it
        q += f"&end_date_min={_iso(START + 4 * 86400)}&end_date_max={_iso(END + 4 * 3600)}" if closed else "&active=true"
        rows = _get(f"{GAMMA}/markets?{q}")
        out += rows
        if len(rows) < 100:
            break
    return out


def _history(token: str) -> list[tuple[int, float]]:
    base = f"{DATA}/v2/prices-history?token_id={token}&start={START}&end={END}&bucket_seconds={STEP}&limit=1000"
    out: list[tuple[int, float]] = []
    cursor = ""
    for _ in range(10):
        res = _get(base + (f"&cursor={urllib.parse.quote(cursor)}" if cursor else ""))
        out += [(int(h["timestamp"]), float(h["price"])) for h in res.get("data") or []]
        pg = res.get("pagination") or {}
        cursor = str(pg["next_cursor"]) if pg.get("has_more") and pg.get("next_cursor") else ""
        if not cursor:
            break
    return sorted(set(out))


def fetch(path: str, n_open: int = 320, n_closed: int = 300) -> None:
    """The busiest open markets today plus recently closed ones, games left out (P09's rule)."""
    picked: list[tuple[dict, bool]] = []
    for closed, n in ((False, n_open), (True, n_closed)):
        rows = [m for m in _listing(closed) if not _is_game(m) and m.get("clobTokenIds") and m.get("enableOrderBook")]
        picked += [(m, closed) for m in rows[:n]]

    def one(mc: tuple[dict, bool]) -> dict:
        m, closed = mc
        return {
            "id": m["conditionId"], "question": m.get("question"), "closed": closed, "endDate": m.get("endDate"),
            "volume24hr": float(m.get("volume24hr") or 0), "liquidity": float(m.get("liquidityNum") or 0),
            "outcomePrices": m.get("outcomePrices"), "uma": m.get("umaResolutionStatus"),
            "event": next((str(e["id"]) for e in m.get("events") or [] if e.get("id")), None),
            "history": _history(json.loads(m["clobTokenIds"])[0]),
        }  # fmt: skip

    with ThreadPoolExecutor(16) as ex:
        markets = list(ex.map(one, picked))
    json.dump({"start": START, "end": END, "markets": markets}, open(path, "w"))


def grid(m: dict) -> tuple[int, np.ndarray, np.ndarray]:
    """(first timestamp, prices, age in steps) on the 5-minute grid, forward-filled like intel/forecast.ts.

    A resolved market's tape ends when one side of its book goes; the outcome is then the
    price (forecast.ts realizedAt), so the largest moves are not dropped.
    """
    pts = [(t - t % STEP, p) for t, p in m["history"] if 0.0 <= p <= 1.0]
    t0, t1 = pts[0][0], pts[-1][0]
    n = (t1 - t0) // STEP + 1
    px = np.full(n, np.nan)
    for t, p in pts:
        px[(t - t0) // STEP] = p  # the last price in a bucket wins
    age = np.zeros(n, dtype=np.int64)
    for i in range(1, n):
        if np.isnan(px[i]):
            px[i], age[i] = px[i - 1], age[i - 1] + 1
    outcome = _outcome(m)
    if outcome is not None and t1 < END - STEP:
        tail = min(max(SWEEP), (END - t1) // STEP)
        px = np.concatenate([px, np.full(tail, outcome)])
        age = np.concatenate([age, np.zeros(tail, dtype=np.int64)])
    return t0, px, age


def _outcome(m: dict) -> float | None:
    if not m["closed"]:
        return None
    try:
        yes = float(json.loads(m["outcomePrices"])[0])
    except Exception:
        return None
    return yes if yes in (0.0, 1.0) else None  # a 50/50 is a resolution only if UMA says so: left out


def cases(data: dict, per_market: int | None = PER_MARKET) -> list[dict]:
    """Forecast moments: every 2 hours on the clock, so scored windows never overlap."""
    out: list[dict] = []
    for m in data["markets"]:
        if len(m["history"]) < MIN_BARS:
            continue
        t0, px, age = grid(m)
        real = len(px) if _outcome(m) is None else (m["history"][-1][0] - m["history"][-1][0] % STEP - t0) // STEP + 1
        first = -(-(t0 + MIN_CONTEXT * STEP) // (24 * STEP)) * 24 * STEP
        ks = [(t - t0) // STEP for t in range(first, t0 + (real - 1) * STEP + 1, 24 * STEP)]
        ks = [k for k in ks if k < real and age[k] <= MAX_STALE and k + max(HORIZONS) < len(px)]
        if per_market and len(ks) > per_market:  # evenly spread, no randomness
            ks = [ks[int(round(j * (len(ks) - 1) / (per_market - 1)))] for j in range(per_market)]
        for k in ks:
            y = {h: (float(px[k + h]) if k + h < len(px) and age[k + h] <= MAX_STALE else None) for h in SWEEP}
            if y[6] is None or y[24] is None:  # P09 scored both horizons or neither
                continue
            out.append({"market": m["id"], "t": t0 + k * STEP, "k": int(k), "y": y})
    return out


def context(data_by_id: dict, c: dict, points: int) -> np.ndarray:
    _, px, _ = data_by_id[c["market"]]
    return px[max(0, c["k"] + 1 - points) : c["k"] + 1]


# ───────────────────────────── forecasts ─────────────────────────────


def run(data: dict, out: Path, names: list[str], per_market: int | None) -> None:
    import intel_app as ia

    cs = cases(data, per_market)
    grids = {m["id"]: grid(m) for m in data["markets"] if len(m["history"]) >= MIN_BARS}
    tag = f"n{per_market or 0}"
    json.dump(cs, open(out / f"cases-{tag}.json", "w"))
    rw = [cm.random_walk_forecast(context(grids, c, ENGINE_POINTS), max(SWEEP)) for c in cs]
    np.save(out / f"rw-{tag}.npy", np.array([[f["q10"], f["q50"], f["q90"]] for f in rw]))
    for name in names:
        checkpoint, space, points, max_context = CONFIGS[name]
        rt = ia.TimesFMRuntime(ia.TimesFMConfig(checkpoint=checkpoint, max_context=max_context, max_horizon=128, batch_size=32))
        t = time.time()
        fc: list[dict] = []
        for i in range(0, len(cs), 256):
            fc += rt.forecast_contexts([context(grids, c, points) for c in cs[i : i + 256]], max(SWEEP), space, cm.REQUIRED_QUANTILES)
            print(f"{name}: {len(fc)}/{len(cs)} in {time.time() - t:.0f}s", file=sys.stderr, flush=True)
        np.save(out / f"{name}-{tag}.npy", np.array([[f["q10"], f["q50"], f["q90"]] for f in fc]))


# ───────────────────────────── scoring (pathscore.ts) ─────────────────────────────


def band_loss(q: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Mean pinball loss of q10/q50/q90; q is (n, 3)."""
    q = np.sort(np.clip(q, 0.0, 1.0), axis=1)  # forecast.ts clamps and sorts before it stores
    return np.mean([cm.pinball_loss(y, q[:, j], tau) for j, tau in enumerate((0.1, 0.5, 0.9))], axis=0)


def cluster_means(v: np.ndarray, keys: np.ndarray, resamples: int = 2000, seed: int = 11) -> np.ndarray:
    """The mean of v on each resample of whole clusters."""
    uniq, inv = np.unique(keys, return_inverse=True)
    s, n = np.bincount(inv, weights=v), np.bincount(inv)
    pick = np.random.default_rng(seed).integers(0, len(uniq), size=(resamples, len(uniq)))
    return s[pick].sum(1) / n[pick].sum(1)


def cluster_interval(v: np.ndarray, keys: np.ndarray, resamples: int = 2000, seed: int = 11, level: float = 0.95) -> tuple[float, float]:
    if len(np.unique(keys)) < 2:
        return -np.inf, np.inf
    means = cluster_means(v, keys, resamples, seed)
    return float(np.quantile(means, (1 - level) / 2)), float(np.quantile(means, (1 + level) / 2))


def compare(model: np.ndarray, naive: np.ndarray, y: np.ndarray, market: np.ndarray, day: np.ndarray) -> dict:
    """compareBands: mean of (model loss - naive loss), the wider of the two cluster intervals."""
    lm, ln = band_loss(model, y), band_loss(naive, y)
    d = lm - ln
    (a0, a1), (b0, b1) = cluster_interval(d, market), cluster_interval(d, day, seed=12)
    low, high, base = min(a0, b0), max(a1, b1), float(ln.mean())
    cov = lambda q: float(np.mean((y >= np.clip(q[:, 0], 0, 1) - 1e-9) & (y <= np.clip(q[:, 2], 0, 1) + 1e-9)))  # noqa: E731
    per_q = [float(np.mean(cm.pinball_loss(y, model[:, j], t) - cm.pinball_loss(y, naive[:, j], t))) / base / 3 for j, t in enumerate((0.1, 0.5, 0.9))]
    return {
        "n": int(len(y)), "markets": int(len(set(market))), "days": int(len(set(day))),
        "coverage": cov(model), "naive_coverage": cov(naive),
        "half_width": float(np.mean(model[:, 2] - model[:, 0]) / 2), "naive_half_width": float(np.mean(naive[:, 2] - naive[:, 0]) / 2),
        "loss": float(lm.mean()), "naive_loss": base,
        "diff_pct": 100 * float(d.mean()) / base, "low_pct": 100 * low / base, "high_pct": 100 * high / base,
        "by_quantile_pct": [100 * x for x in per_q],  # the q10, q50 and q90 shares of diff_pct
        "beats": bool(high < 0 and len(y) >= 200 and len(set(market)) >= 8 and len(set(day)) >= 5),
    }  # fmt: skip


def report(data: dict, out: Path, per_market: int | None, horizons: tuple[int, ...] = HORIZONS) -> dict:
    tag = f"n{per_market or 0}"
    cs = json.load(open(out / f"cases-{tag}.json"))
    meta = {m["id"]: m for m in data["markets"]}
    rw = np.load(out / f"rw-{tag}.npy")
    market = np.array([c["market"] for c in cs])
    t = np.array([c["t"] for c in cs])
    grids = {m["id"]: grid(m) for m in data["markets"] if len(m["history"]) >= MIN_BARS}
    last = np.array([grids[c["market"]][1][c["k"]] for c in cs])
    flat = np.array([np.ptp(context(grids, c, ENGINE_POINTS)) == 0 for c in cs])
    vol = np.array([meta[i]["volume24hr"] for i in market])
    closed = np.array([meta[i]["closed"] for i in market])
    end = np.array([_ts(meta[i].get("endDate")) for i in market])
    open_vol = np.median([m["volume24hr"] for m in data["markets"] if not m["closed"] and m["id"] in set(market)])
    res: dict = {}
    for f in sorted(out.glob(f"*-{tag}.npy")):
        name = f.name[: -len(f"-{tag}.npy")]
        if name == "rw":
            continue
        q = np.load(f)

        def stack(hs: tuple[int, ...], mask: np.ndarray | None = None) -> dict | None:
            parts = []
            for h in hs:
                y = np.array([np.nan if c["y"][str(h)] is None else c["y"][str(h)] for c in cs], dtype=float)
                ok = ~np.isnan(y) if mask is None else ~np.isnan(y) & mask
                parts.append((q[ok, :, h - 1], rw[ok, :, h - 1], y[ok], market[ok], (t[ok] // 86400)))
            n = sum(len(p[2]) for p in parts)
            if n < 50:
                return None
            return compare(*[np.concatenate([p[j] for p in parts]) for j in range(5)])

        y24 = np.array([c["y"]["24"] for c in cs], dtype=float)
        seg = {
            "all": stack(horizons),
            **{f"{h * 5} min": stack((h,)) for h in horizons},
            "price 10-90c": stack(horizons, (last >= 0.1) & (last <= 0.9)),
            "price outside 10-90c": stack(horizons, (last < 0.1) | (last > 0.9)),
            "open, busier half by 24h volume": stack(horizons, ~closed & (vol >= open_vol)),
            "open, quieter half": stack(horizons, ~closed & (vol < open_vol)),
            "closed since": stack(horizons, closed),
            "under 72 h to end date": stack(horizons, end - t < 72 * 3600),
            "72 h or more to end date": stack(horizons, end - t >= 72 * 3600),
            "price moved within 2 h": stack(horizons, y24 != last),
            "price unchanged after 2 h": stack(horizons, y24 == last),
            # TimesFM answers a history without a single change with a band of zero width
            "history completely flat": stack(horizons, flat),
            "history with at least one change": stack(horizons, ~flat),
        }
        res[name] = seg
    return res


def extras(data: dict, out: Path, per_market: int | None) -> dict:
    """Exploratory only: horizon sweep, the model's width around the walk's median, a calibrated walk."""
    tag = f"n{per_market or 0}"
    cs = json.load(open(out / f"cases-{tag}.json"))
    rw = np.load(out / f"rw-{tag}.npy")
    market = np.array([c["market"] for c in cs])
    day = np.array([c["t"] for c in cs]) // 86400
    grids = {m["id"]: grid(m) for m in data["markets"] if len(m["history"]) >= MIN_BARS}
    last = np.array([grids[c["market"]][1][c["k"]] for c in cs])
    res: dict = {}

    def at(h: int) -> tuple[np.ndarray, np.ndarray]:
        y = np.array([np.nan if c["y"][str(h)] is None else c["y"][str(h)] for c in cs], dtype=float)
        return y, ~np.isnan(y)

    for f in sorted(out.glob(f"*-{tag}.npy")):
        name = f.name[: -len(f"-{tag}.npy")]
        if name == "rw":
            continue
        q = np.load(f)
        r: dict = {"sweep": {}}
        for h in SWEEP:
            y, ok = at(h)
            r["sweep"][f"{h * 5} min"] = compare(q[ok, :, h - 1], rw[ok, :, h - 1], y[ok], market[ok], day[ok])
        parts_c, parts_k = [], []
        split = np.median(np.unique(day))
        for h in HORIZONS:
            y, ok = at(h)
            m, b = q[:, :, h - 1], rw[:, :, h - 1]
            # the model's width, the walk's median: both halves of the band shifted onto the last price
            lm, ll = cm.logit(m), cm.logit(last)[:, None]
            centred = cm.sigmoid(lm - lm[:, 1:2] + ll)
            parts_c.append((centred[ok], b[ok], y[ok], market[ok], day[ok]))
            # the walk's width scaled, in log-odds, to cover 80% on the first half of the days
            lb = cm.logit(b)
            fit = ok & (day <= split)
            ks = np.linspace(0.2, 1.5, 131)
            cov = [np.mean((y[fit] >= cm.sigmoid(ll[fit, 0] + k * (lb[fit, 0] - ll[fit, 0])) - 1e-9) & (y[fit] <= cm.sigmoid(ll[fit, 0] + k * (lb[fit, 2] - ll[fit, 0])) + 1e-9)) for k in ks]
            k = float(ks[int(np.argmin(np.abs(np.array(cov) - 0.8)))])
            test = ok & (day > split)
            scaled = cm.sigmoid(ll + k * (lb - ll))
            parts_k.append((m[test], scaled[test], y[test], market[test], day[test], k))
        r["model width around the last price"] = compare(*[np.concatenate([x[j] for x in parts_c]) for j in range(5)])
        r["against a walk fitted to 80% on the first half of the days"] = {
            **compare(*[np.concatenate([x[j] for x in parts_k]) for j in range(5)]),
            "width_scale": [x[5] for x in parts_k],
        }
        res[name] = r
    return res


def leads(data: dict, out: Path, per_market: int | None, resamples: int = 10000) -> dict:
    """PREREG-leads.md: two tests of ctx2048 against the walk, clustered by event, Holm across the two."""
    tag = f"n{per_market or 0}"
    cs = json.load(open(out / f"cases-{tag}.json"))
    rw, q = np.load(out / f"rw-{tag}.npy"), np.load(out / f"ctx2048-{tag}.npy")
    meta = {m["id"]: m for m in data["markets"]}
    market = np.array([c["market"] for c in cs])
    event = np.array([meta[i].get("event") or i for i in market])  # no event id: its own cluster
    day = np.array([c["t"] for c in cs]) // 86400
    grids = {m["id"]: grid(m) for m in data["markets"] if len(m["history"]) >= MIN_BARS}
    last = np.array([grids[c["market"]][1][c["k"]] for c in cs])

    def part(h: int, centred: bool) -> tuple:
        y = np.array([np.nan if c["y"][str(h)] is None else c["y"][str(h)] for c in cs], dtype=float)
        ok = ~np.isnan(y)
        m = q[:, :, h - 1]
        if centred:  # the model's width, the walk's median (the audit's exploratory hybrid)
            lm = cm.logit(m)
            m = cm.sigmoid(lm - lm[:, 1:2] + cm.logit(last)[:, None])
        return m[ok], rw[ok, :, h - 1], y[ok], market[ok], event[ok], day[ok]

    def logit_loss(f: np.ndarray, y: np.ndarray) -> np.ndarray:
        f = cm.logit(np.sort(np.clip(f, 0.0, 1.0), axis=1))
        return np.mean([cm.pinball_loss(cm.logit(y), f[:, j], tau) for j, tau in enumerate((0.1, 0.5, 0.9))], axis=0)

    tests = {
        "A: TimesFM at 5 minutes": [part(1, False)],
        "B: TimesFM width around the last price, 30 and 120 minutes": [part(h, True) for h in HORIZONS],
    }
    res: dict = {}
    for name, parts in tests.items():
        m, b, y, mk, ev, dy = (np.concatenate([p[j] for p in parts]) for j in range(6))
        base = float(band_loss(b, y).mean())
        d = band_loss(m, y) - band_loss(b, y)
        means = cluster_means(d, ev, resamples)
        dl, base_l = logit_loss(m, y) - logit_loss(b, y), float(logit_loss(b, y).mean())
        pct = lambda lohi, k=base: [100 * x / k for x in lohi]  # noqa: E731
        res[name] = {
            "n": int(len(y)), "markets": int(len(set(mk))), "events": int(len(set(ev))), "days": int(len(set(dy))),
            "loss": float(band_loss(m, y).mean()), "naive_loss": base, "diff_pct": 100 * float(d.mean()) / base,
            "p_two_sided": float(max(1 / resamples, min(1.0, 2 * min(np.mean(means >= 0), np.mean(means <= 0))))),
            "event_95_pct": pct(cluster_interval(d, ev, resamples)), "event_975_pct": pct(cluster_interval(d, ev, resamples, level=0.975)),
            "market_95_pct": pct(cluster_interval(d, mk, resamples)), "day_95_pct": pct(cluster_interval(d, dy, resamples, seed=12)),
            "logit_diff_pct": 100 * float(dl.mean()) / base_l, "logit_event_95_pct": pct(cluster_interval(dl, ev, resamples), base_l),
        }  # fmt: skip
    # Holm: the smaller p-value at 2.5% (a 97.5% interval); the other at 5%, and only if the first passes
    first_passed = True
    for i, name in enumerate(sorted(res, key=lambda k: res[k]["p_two_sided"])):
        r = res[name]
        r["holm_level"] = 0.975 if i == 0 else 0.95
        r["holm_pct"] = r["event_975_pct"] if i == 0 else r["event_95_pct"]
        enough = r["n"] >= 200 and r["events"] >= 8 and r["days"] >= 5
        r["passes"] = first_passed = bool(first_passed and enough and r["holm_pct"][1] < 0)
    return res


# ───────────────────────────── calibrated walk (PREREG-rw-calibration.md) ─────────────────────────────

RWCAL_GRID = np.round(np.arange(0.20, 1.5001, 0.01), 2)
RWCAL_EDGES = (0.10, 0.30)  # buckets of min(p, 1 - p)
RWCAL_MIN_CELL = 300
RWCAL_COMPARISONS = (("R1", "R0"), ("R2", "R0"), ("R3", "R0"), ("T", "R1"), ("H", "R1"))


def _rwcal_load(data: dict, out: Path, per_market: int | None) -> dict:
    tag = f"n{per_market or 0}"
    cs = json.load(open(out / f"cases-{tag}.json"))
    meta = {m["id"]: m for m in data["markets"]}
    grids = {m["id"]: grid(m) for m in data["markets"] if len(m["history"]) >= MIN_BARS}
    market = np.array([c["market"] for c in cs])
    tfm = out / f"ctx2048-{tag}.npy"
    return {
        "cs": cs, "rw": np.load(out / f"rw-{tag}.npy"), "tfm": np.load(tfm) if tfm.exists() else None, "market": market,
        "event": np.array([meta[i].get("event") or i for i in market]), "day": np.array([c["t"] for c in cs]) // 86400,
        "last": np.array([grids[c["market"]][1][c["k"]] for c in cs]),
        "y": {h: np.array([np.nan if c["y"][str(h)] is None else c["y"][str(h)] for c in cs], dtype=float) for h in HORIZONS},
    }  # fmt: skip


def _scaled(rw_h: np.ndarray, last: np.ndarray, k: np.ndarray | float) -> np.ndarray:
    """The walk's band with its log-odds distance from the last price multiplied by k."""
    ll = cm.logit(last)[:, None]
    return cm.sigmoid(ll + np.broadcast_to(np.asarray(k, dtype=float), last.shape)[:, None] * (cm.logit(rw_h) - ll))


def _covers(q: np.ndarray, y: np.ndarray) -> np.ndarray:
    return (y >= np.clip(q[:, 0], 0, 1) - 1e-9) & (y <= np.clip(q[:, 2], 0, 1) + 1e-9)


def _gamma_shape(last: np.ndarray) -> np.ndarray:
    p = cm.clip_prob(last)
    return (4 * p * (1 - p)) ** -0.25  # price variance ~ [p(1-p)]^1.5 instead of the walk's ^2


def _fit_k(rw_h: np.ndarray, last: np.ndarray, y: np.ndarray, shape: np.ndarray | float = 1.0) -> float:
    """The smallest scale on the grid that covers at least 80%; 1.50 if none does."""
    for k in RWCAL_GRID:
        if np.mean(_covers(_scaled(rw_h, last, k * shape), y)) >= 0.8:
            return float(k)
    return float(RWCAL_GRID[-1])


def rwcal_fit(data: dict, out: Path, per_market: int | None) -> dict:
    d = _rwcal_load(data, out, per_market)
    last, bucket = d["last"], np.digitize(np.minimum(d["last"], 1 - d["last"]), RWCAL_EDGES)
    ok = {h: ~np.isnan(d["y"][h]) for h in HORIZONS}
    part = lambda h, m=None: (d["rw"][ok[h] if m is None else ok[h] & m, :, h - 1], last[ok[h] if m is None else ok[h] & m], d["y"][h][ok[h] if m is None else ok[h] & m])  # noqa: E731
    pooled = [np.concatenate(x) for x in zip(*[part(h) for h in HORIZONS])]
    fit: dict = {
        "window": [data["start"], data["end"]], "n": int(sum(o.sum() for o in ok.values())),
        "markets": int(len(set(d["market"]))), "events": int(len(set(d["event"]))), "days": int(len(set(d["day"]))),
        "R0_coverage": {str(h * 5): float(np.mean(_covers(*part(h)[::2]))) for h in HORIZONS},
        "R1": {"k": _fit_k(*pooled)}, "R2": {}, "R3": {},
    }  # fmt: skip
    for h in HORIZONS:
        k_h = _fit_k(*part(h))
        cells, ns = [], []
        for b in range(len(RWCAL_EDGES) + 1):
            n = int((ok[h] & (bucket == b)).sum())
            ns.append(n)
            cells.append(_fit_k(*part(h, bucket == b)) if n >= RWCAL_MIN_CELL else k_h)
        fit["R2"][str(h * 5)] = {"pooled": k_h, "cells": cells, "n": ns}
        r, l, y = part(h)
        fit["R3"][str(h * 5)] = _fit_k(r, l, y, _gamma_shape(l))
    return fit


def _rwcal_band(name: str, fit: dict, d: dict, h: int) -> np.ndarray | None:
    rw_h, last = d["rw"][:, :, h - 1], d["last"]
    if name == "R0":
        return rw_h
    if name == "R1":
        return _scaled(rw_h, last, fit["R1"]["k"])
    if name == "R2":
        return _scaled(rw_h, last, np.array(fit["R2"][str(h * 5)]["cells"])[np.digitize(np.minimum(last, 1 - last), RWCAL_EDGES)])
    if name == "R3":
        return _scaled(rw_h, last, fit["R3"][str(h * 5)] * _gamma_shape(last))
    if d["tfm"] is None:
        return None
    m = d["tfm"][:, :, h - 1]
    if name == "H":
        lm = cm.logit(m)
        m = cm.sigmoid(lm - lm[:, 1:2] + cm.logit(last)[:, None])
    return m


def rwcal(data: dict, out: Path, fit: dict, per_market: int | None, resamples: int = 10000) -> dict:
    d = _rwcal_load(data, out, per_market)
    ok = {h: ~np.isnan(d["y"][h]) for h in HORIZONS}
    cat = lambda key: np.concatenate([d[key][ok[h]] for h in HORIZONS])  # noqa: E731
    y, mk, ev, dy = np.concatenate([d["y"][h][ok[h]] for h in HORIZONS]), cat("market"), cat("event"), cat("day")
    hz = np.concatenate([np.full(int(ok[h].sum()), h) for h in HORIZONS])

    def logit_loss(f: np.ndarray) -> np.ndarray:
        f = cm.logit(np.sort(np.clip(f, 0.0, 1.0), axis=1))
        return np.mean([cm.pinball_loss(cm.logit(y), f[:, j], tau) for j, tau in enumerate((0.1, 0.5, 0.9))], axis=0)

    bands: dict[str, np.ndarray] = {}
    res: dict = {"n": int(len(y)), "markets": int(len(set(mk))), "events": int(len(set(ev))), "days": int(len(set(dy))), "candidates": {}, "comparisons": {}}
    for name in ("R0", "R1", "R2", "R3", "T", "H"):
        parts = [_rwcal_band(name, fit, d, h) for h in HORIZONS]
        if parts[0] is None:
            res["candidates"][name] = None
            continue
        q = bands[name] = np.sort(np.clip(np.concatenate([p[ok[h]] for p, h in zip(parts, HORIZONS)]), 0.0, 1.0), axis=1)
        res["candidates"][name] = {
            "loss": float(band_loss(q, y).mean()), "logit_loss": float(logit_loss(q).mean()),
            "half_width": float(np.mean(q[:, 2] - q[:, 0]) / 2), "coverage": float(np.mean(_covers(q, y))),
            **{f"coverage_{h * 5}": float(np.mean(_covers(q[hz == h], y[hz == h]))) for h in HORIZONS},
            **{f"half_width_{h * 5}": float(np.mean(q[hz == h, 2] - q[hz == h, 0]) / 2) for h in HORIZONS},
            **{f"n_{h * 5}": int((hz == h).sum()) for h in HORIZONS},
        }  # fmt: skip

    def one(a: str, b: str) -> dict | None:
        if a not in bands or b not in bands:
            return None
        d_, base = band_loss(bands[a], y) - band_loss(bands[b], y), float(band_loss(bands[b], y).mean())
        dl, base_l = logit_loss(bands[a]) - logit_loss(bands[b]), float(logit_loss(bands[b]).mean())
        means = cluster_means(d_, ev, resamples)
        pct = lambda lohi, k=base: [100 * x / k for x in lohi]  # noqa: E731
        return {
            "diff_pct": 100 * float(d_.mean()) / base,
            "p_two_sided": float(max(1 / resamples, min(1.0, 2 * min(np.mean(means >= 0), np.mean(means <= 0))))),
            "event_95_pct": pct(cluster_interval(d_, ev, resamples)), "market_95_pct": pct(cluster_interval(d_, mk, resamples)),
            "day_95_pct": pct(cluster_interval(d_, dy, resamples, seed=12)),
            "logit_diff_pct": 100 * float(dl.mean()) / base_l, "logit_event_95_pct": pct(cluster_interval(dl, ev, resamples), base_l),
            "_d": d_, "_base": base,
        }  # fmt: skip

    planned = {f"{a} vs {b}": one(a, b) for a, b in RWCAL_COMPARISONS}
    # Holm over the five planned comparisons; one that could not be run stays in the family as a failure
    order = sorted(planned, key=lambda k: planned[k]["p_two_sided"] if planned[k] else 2.0)
    alive, enough = True, res["n"] >= 200 and res["events"] >= 8 and res["days"] >= 5
    for i, name in enumerate(order):
        r = planned[name]
        if r is None:
            planned[name], alive = {"not_run": True, "passes": False}, False
            continue
        level = 1 - 0.05 / (len(order) - i)
        r["holm_level"] = level
        r["holm_pct"] = [100 * x / r["_base"] for x in cluster_interval(r["_d"], ev, resamples, level=level)]
        r["passes"] = alive = bool(alive and enough and r["holm_pct"][1] < 0)
    res["comparisons"] = {k: {x: v for x, v in r.items() if not x.startswith("_")} for k, r in planned.items()}
    for a, b in (("R2", "R1"), ("R3", "R1")):  # reported, never deciding
        r = one(a, b)
        res["comparisons"][f"{a} vs {b} (not in the family)"] = {x: v for x, v in r.items() if not x.startswith("_")}
    c1 = res["candidates"]["R1"]
    res["R1_coverage_guard"] = bool(min(c1[f"coverage_{h * 5}"] for h in HORIZONS) >= 0.77)
    res["R1_passes"] = bool(res["comparisons"]["R1 vs R0"]["passes"] and res["R1_coverage_guard"])
    return res


def _iso(t: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))


def _ts(s: str | None) -> float:
    import datetime as dt

    try:
        return dt.datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except Exception:
        return float("inf")


def _row(name: str, r: dict | None) -> str:
    if r is None:
        return f"| {name} | too few | | | |"
    return (
        f"| {name} | {r['n']:,} ({r['markets']}) | {100 * r['coverage']:.1f}% / {100 * r['naive_coverage']:.1f}% | "
        f"{100 * r['half_width']:.2f} / {100 * r['naive_half_width']:.2f} | {r['diff_pct']:+.1f}% [{r['low_pct']:+.1f}%, {r['high_pct']:+.1f}%] |"
    )


if __name__ == "__main__":
    cmd = sys.argv[1]
    per = int(os.environ.get("PER_MARKET", PER_MARKET)) or None
    if cmd == "fetch":
        fetch(sys.argv[2])
    elif cmd == "run":
        Path(sys.argv[3]).mkdir(parents=True, exist_ok=True)
        run(json.load(open(sys.argv[2])), Path(sys.argv[3]), sys.argv[4:], per)
    elif cmd == "report":
        res = report(json.load(open(sys.argv[2])), Path(sys.argv[3]), per)
        for name, seg in res.items():
            print(f"\n### {name}\n\n| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |\n|---|---|---|---|---|")
            for k, r in seg.items():
                print(_row(k, r))
            print("\nshares of the difference from q10, q50, q90:", ", ".join(f"{x:+.1f}%" for x in seg["all"]["by_quantile_pct"]))
        json.dump(res, open(Path(sys.argv[3]) / f"report-n{per or 0}.json", "w"), indent=1)
    elif cmd == "extras":
        res = extras(json.load(open(sys.argv[2])), Path(sys.argv[3]), per)
        for name, r in res.items():
            print(f"\n### {name} (exploratory)\n\n| | n (markets) | coverage, model / random walk | half-width in points, model / random walk | pinball loss, model vs random walk (95%) |\n|---|---|---|---|---|")
            for k, v in r["sweep"].items():
                print(_row(k, v))
            for k in list(r)[1:]:
                print(_row(k, r[k]))
            print("width scale fitted:", r[list(r)[2]]["width_scale"])
        json.dump(res, open(Path(sys.argv[3]) / f"extras-n{per or 0}.json", "w"), indent=1)
    elif cmd == "leads":
        res = leads(json.load(open(sys.argv[2])), Path(sys.argv[3]), per)
        iv = lambda x: f"[{x[0]:+.1f}%, {x[1]:+.1f}%]"  # noqa: E731
        print("| | n (markets, events, days) | pinball loss vs random walk | Holm interval, by event | 95% by event | 95% by market | 95% by day | log-odds space (95% by event) | passes |\n|---|---|---|---|---|---|---|---|---|")
        for name, r in res.items():
            print(
                f"| {name} | {r['n']:,} ({r['markets']}, {r['events']}, {r['days']}) | {r['diff_pct']:+.1f}% | {iv(r['holm_pct'])} at {100 * r['holm_level']:.1f}% | "
                f"{iv(r['event_95_pct'])} | {iv(r['market_95_pct'])} | {iv(r['day_95_pct'])} | {r['logit_diff_pct']:+.1f}% {iv(r['logit_event_95_pct'])} | {'yes' if r['passes'] else 'no'} |"
            )
        json.dump(res, open(Path(sys.argv[3]) / f"leads-n{per or 0}.json", "w"), indent=1)
    elif cmd == "rwcal-fit":
        fit = rwcal_fit(json.load(open(sys.argv[2])), Path(sys.argv[3]), per)
        print(json.dumps(fit, indent=1))
        json.dump(fit, open(Path(sys.argv[3]) / "fit.json", "w"), indent=1)
    elif cmd == "rwcal":
        res = rwcal(json.load(open(sys.argv[2])), Path(sys.argv[3]), json.load(open(sys.argv[4])), per)
        iv = lambda x: f"[{x[0]:+.1f}%, {x[1]:+.1f}%]"  # noqa: E731
        print(f"n = {res['n']:,} ({res['markets']} markets, {res['events']} events, {res['days']} days)\n")
        print("| candidate | pinball loss | half-width, points (30 / 120 min) | coverage 30 min | coverage 120 min | coverage pooled |\n|---|---|---|---|---|---|")
        for name, c in res["candidates"].items():
            print(f"| {name} | not run | | | | |" if c is None else f"| {name} | {c['loss']:.5f} | {100 * c['half_width_30']:.2f} / {100 * c['half_width_120']:.2f} | {100 * c['coverage_30']:.1f}% | {100 * c['coverage_120']:.1f}% | {100 * c['coverage']:.1f}% |")
        print("\n| comparison | pinball loss | Holm interval, by event | 95% by event | 95% by market | 95% by day | log-odds space (95% by event) | passes |\n|---|---|---|---|---|---|---|---|")
        for name, r in res["comparisons"].items():
            if r.get("not_run"):
                print(f"| {name} | not run | | | | | | no |")
                continue
            holm = f"{iv(r['holm_pct'])} at {100 * r['holm_level']:.2f}%" if "holm_pct" in r else "-"
            print(f"| {name} | {r['diff_pct']:+.1f}% | {holm} | {iv(r['event_95_pct'])} | {iv(r['market_95_pct'])} | {iv(r['day_95_pct'])} | {r['logit_diff_pct']:+.1f}% {iv(r['logit_event_95_pct'])} | {('yes' if r['passes'] else 'no') if 'passes' in r else '-'} |")
        print(f"\nR1 coverage guard (>= 77% at both horizons): {res['R1_coverage_guard']}; R1 passes: {res['R1_passes']}")
        json.dump(res, open(Path(sys.argv[3]) / f"rwcal-n{per or 0}.json", "w"), indent=1)
