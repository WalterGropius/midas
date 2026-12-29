"""The second forecaster's routing and settings (needs no model): `python3 -m pytest modal/test_challenger.py -q`."""

from __future__ import annotations

import sys
import types
from typing import Any

import numpy as np
import pytest

import core_math as cm
import intel_app as ia

CHRONOS = "amazon/chronos-3-base"


def test_challenger_is_off_by_default_and_only_ever_chronos(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MIDAS_FORECAST_CHALLENGER", raising=False)
    assert ia.challenger_config() is None
    monkeypatch.setenv("MIDAS_FORECAST_CHALLENGER", CHRONOS)
    cfg = ia.challenger_config()
    assert cfg is not None and cfg.checkpoint == CHRONOS and cfg.family == "chronos-3"
    # TimesFM 3 weights may not be used commercially, and its image lacks the package anyway
    monkeypatch.setenv("MIDAS_FORECAST_CHALLENGER", "google/timesfm-3.0-pytorch")
    with pytest.raises(ValueError):
        ia.challenger_config()


def test_decile_indices() -> None:
    levels = [0.001, 0.005, *[round(0.01 * i, 2) for i in range(1, 100)], 0.995, 0.999]
    assert [levels[i] for i in cm.decile_indices(levels)] == list(cm.DECILES)
    with pytest.raises(ValueError):
        cm.decile_indices([0.05, 0.5, 0.95])


def test_requested_model() -> None:
    assert cm.requested_model({}) is None
    assert cm.requested_model({"model": CHRONOS}) == CHRONOS
    for bad in ("", 3, ["x"], "x" * 1000):
        with pytest.raises(cm.ValidationError):
            cm.requested_model({"model": bad})


def test_chronos_adapter_asks_for_independent_unclamped_forecasts(monkeypatch: pytest.MonkeyPatch) -> None:
    """The library's defaults mix the series of a batch, clamp at 0 and round: all three are wrong in log-odds."""
    torch = pytest.importorskip("torch")
    seen: dict[str, Any] = {}
    levels = [round(0.01 * i, 2) for i in range(1, 100)]

    class Pipeline:
        quantiles, model_context_length, model_prediction_length = levels, 32768, 1024

        @classmethod
        def from_pretrained(cls, *_: Any, **__: Any) -> "Pipeline":
            return cls()

        def predict(self, xs: list[np.ndarray], **kw: Any) -> list[Any]:
            seen.update(kw)
            # a quantile's value is its level plus the step, shaped (1, quantiles, horizon) like the real one
            return [torch.tensor(np.add.outer(levels, np.arange(kw["prediction_length"], dtype=float))[None]) for _ in xs]

    monkeypatch.setitem(sys.modules, "chronos", types.SimpleNamespace(Chronos3Pipeline=Pipeline))
    model = ia._Chronos3(ia.TimesFMConfig(checkpoint=CHRONOS, device="cpu"))
    point, q = model.forecast([np.zeros(20, np.float32)] * 2, 3)
    assert point.shape == (2, 3) and q.shape == (2, 3, 9)
    np.testing.assert_allclose(q[0, 2], np.array(cm.DECILES) + 2)
    np.testing.assert_allclose(point, q[..., 4])
    assert (seen["cross_learning"], seen["clip_nonnegative"], seen["snap_integers"]) == (False, False, False)


def test_forecast_route_never_answers_with_another_model() -> None:
    pytest.importorskip("httpx")
    client = pytest.importorskip("fastapi.testclient")

    class Backend:
        max_horizon = 128

        def __init__(self, name: str) -> None:
            self.model_name = name

        def info(self) -> dict[str, Any]:
            return {"enabled": True}

        async def forecast(self, req: dict[str, Any]) -> dict[str, Any]:
            return {"forecasts": [{"id": s["id"], "model": self.model_name} for s in req["series"]]}

    body = {"series": [{"id": "a", "values": [0.5] * 20}], "horizon": 4}
    app = lambda challenger: client.TestClient(ia.create_app(Backend("timesfm"), None, token="t", challenger=challenger))  # noqa: E731
    post = lambda c, b: c.post("/forecast", json=b, headers={"authorization": "Bearer t"})  # noqa: E731
    both, alone = app(Backend(CHRONOS)), app(None)
    assert post(both, body).json()["forecasts"][0]["model"] == "timesfm"
    assert post(both, {**body, "model": CHRONOS}).json()["forecasts"][0]["model"] == CHRONOS
    assert post(alone, {**body, "model": CHRONOS}).status_code == 501
