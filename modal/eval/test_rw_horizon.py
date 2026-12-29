"""The per-horizon walk test's own rules: `python3 -m pytest modal/eval/test_rw_horizon.py -q`."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

import rw_horizon as rh

be = rh.be


def world(moments: int = 2000, sigma: dict | None = None, still: float = 0.0, jumps: float = 0.0, walk: float = 0.1, seed: int = 1) -> dict:
    """Prices whose true h-step log-odds deviation is `sigma[h]`, under a walk that says `walk * sqrt(h)`.

    `still` of them do not move at all, `jumps` of them leave any band.
    """
    rng = np.random.default_rng(seed)
    sigma = sigma or {h: 0.5 * walk * h**0.5 for h in be.HORIZONS}
    last = np.tile(rng.uniform(0.2, 0.8, moments), 2)
    h = np.repeat(be.HORIZONS, moments)
    l0 = be.cm.logit(last)
    step = np.where(rng.random(len(h)) < still, 0.0, rng.normal(0, [sigma[x] for x in h]))
    half = be.cm.Z90 * walk * np.sqrt(h)
    step = np.where(rng.random(len(h)) < jumps, np.sign(step) * 2 * half, step)
    y = np.where(step == 0, last, be.cm.sigmoid(l0 + step))
    q = np.column_stack([be.cm.sigmoid(l0 - half), last, be.cm.sigmoid(l0 + half)])
    m = np.tile(np.arange(moments) % 60, 2)
    return {
        "market": m.astype(str), "event": (m % 30).astype(str), "day": np.tile(np.arange(moments) % 14, 2),
        "last": last, "h": h, "y": y, "rw": q, "tfm": None,
    }  # fmt: skip


def test_fit_finds_each_horizons_own_scale() -> None:
    fit = rh.fit_scales(world(20_000, {6: 0.4 * 0.1 * 6**0.5, 24: 0.9 * 0.1 * 24**0.5}))
    assert fit["P"]["30"]["k"] == pytest.approx(0.4, abs=0.03) and fit["P"]["120"]["k"] == pytest.approx(0.9, abs=0.05)
    assert fit["M"]["30"]["k"] == pytest.approx(0.4, abs=0.03) and fit["P"]["30"]["identified"]


def test_a_fit_on_the_edge_is_not_a_fit() -> None:
    d = world(5000, {6: 0.05 * 0.1 * 6**0.5, 24: 3 * 0.1 * 24**0.5})
    fit = rh.fit_scales(d)
    assert (fit["P"]["30"]["k"], fit["P"]["120"]["k"]) == (0.2, 1.5)
    assert not fit["P"]["30"]["identified"] and not fit["P"]["120"]["identified"]
    assert not fit["M"]["120"]["fitted"]
    res = rh.evaluate(d, fit, 500)
    assert res["rule"]["a_holm_below_zero"] and res["verdict"] == "failed"
    assert res["comparisons"]["M vs R0"] == {"not_run": True, "passes": False}


def test_narrowing_a_walk_that_is_too_wide_passes_and_narrowing_the_right_one_does_not() -> None:
    # small moves far inside the walk's band, and 16% that no width would hold
    wide = {"sigma": {h: 0.3 * 0.1 * h**0.5 for h in be.HORIZONS}, "jumps": 0.16}
    fit = rh.fit_scales(world(seed=2, **wide))
    res = rh.evaluate(world(**wide), fit, 500)
    assert all(res["rule"].values()) and res["verdict"] == "passed", res["rule"]
    right = rh.evaluate(world(sigma={h: 0.1 * h**0.5 for h in be.HORIZONS}), fit, 500)
    assert not right["comparisons"]["P vs R0"]["passes"] and right["verdict"] == "failed"
    few = rh.evaluate(world(90), fit, 500)
    assert few["verdict"].startswith("not run")


def test_the_moved_guard_sees_what_overall_coverage_hides() -> None:
    d = world(4000, still=0.85)
    narrow = {"P": {k: {"k": 0.25, "identified": True} for k in ("30", "120")}, "M": {k: {"k": None, "fitted": False} for k in ("30", "120")}}
    res = rh.evaluate(d, narrow, 200)
    assert res["rule"]["b_coverage_all"] and not res["rule"]["c_coverage_moved"] and res["verdict"] == "failed"


def test_runs_once_and_only_in_its_window(tmp_path: Path) -> None:
    result = tmp_path / "result.json"
    assert "too early" in str(rh.refusal(rh.EVAL_WINDOW[1], result))
    assert rh.refusal(rh.RUN_FROM, result) is None
    assert "too late" in str(rh.refusal(rh.RUN_UNTIL, result))
    result.write_text("{}")
    assert "one look" in str(rh.refusal(rh.RUN_FROM, result))


def test_the_committed_scales_come_from_the_committed_cases() -> None:
    d = rh.read_cases(rh.RESULTS / "fit-cases.csv.gz")
    stored = json.loads((rh.RESULTS / "fit.json").read_text())
    fit = rh.fit_scales(d)
    assert fit["moments"] == stored["moments"] == 3920 + 4396  # both of #95's blocks, whole
    assert {h: c["k"] for h, c in fit["P"].items()} == {h: c["k"] for h, c in stored["P"].items()}


def test_an_evaluation_runs_end_to_end_on_made_up_prices(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(be, "START", rh.EVAL_WINDOW[0])
    monkeypatch.setattr(be, "END", rh.EVAL_WINDOW[1])
    rng = np.random.default_rng(4)
    markets = []
    for i in range(12):
        path = be.cm.sigmoid(np.cumsum(rng.normal(0, 0.02, 14 * 288)))
        tape = [(rh.EVAL_WINDOW[0] + j * 300, round(float(p), 3)) for j, p in enumerate(path)]
        markets.append({"id": f"m{i}", "closed": False, "event": f"e{i}", "history": tape})
    rh.write_cases(tmp_path / "c.csv.gz", rh.case_rows({"markets": markets}))
    d = rh.read_cases(tmp_path / "c.csv.gz")
    assert len(d["y"]) == 12 * 14 * 2
    fit = json.loads((rh.RESULTS / "fit.json").read_text())
    res = rh.evaluate(d, fit, 200) | {"run_at": "x", "fit_sha256": "0" * 64, "fit_committed_at": "x"}
    text = rh.markdown(json.loads(json.dumps(res)))
    assert "| P |" in text and "| T vs P | not run" in text
