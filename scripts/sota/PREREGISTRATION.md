# SOTA inject — pre-registration: an empirical band for the fallback forecaster

Written 2026-12-21 ~20:40 UTC and pushed before any price history was
downloaded and before the candidate was run on anything. The result is
reported whatever it is; a null leaves the default alone.

## Why this one

`path_band` exists to answer one question: does the 10–90% band hold 80% of
realized prices? The band every deployment without a GPU service gets is
`randomWalkForecast` (`packages/core/src/forecast-local.ts`): a Gaussian in
log-odds, EWMA(0.94) of one-step changes, widened by √h. Prediction-market
series are forward-filled between trades (many exact zeros) and move in jumps,
so neither the Gaussian shape nor √h scaling is likely to hold. The band is
the "normal noise" a predicted move has to stand out from, so a band that is
too narrow passes noise and one that is too wide blocks real moves.

## Baseline and candidate (both fixed now; nothing is tuned on the data)

- **Baseline** `logit-random-walk`: `randomWalkForecast` as on wave-1, unchanged.
- **Candidate** `logit-empirical-walk`: same median (last price). The h-step
  band is the 10% and 90% quantile of the *symmetrized* overlapping h-step
  log-odds changes seen in the same context window (each change d counted as
  +d and −d, so there is no drift and the band is symmetric in log-odds).
  With fewer than 30 h-step changes in the window it returns the baseline for
  that horizon. Half-width in log-odds is floored at 1.2816 × 0.005, the
  baseline's floor at one step. No other parameters.

## Data

- Universe: the first page (100 rows) of Gamma `/markets` with
  `active=true&closed=false&order=volume24hr&ascending=false`, as returned at
  run time. A market enters if its YES token has ≥ 576 five-minute points in
  the window. Markets dropped and why are counted.
- Prices: `data-api.polymarket.com/v2/prices-history`, `bucket_seconds=300`,
  the 7 days ending at run time, forward-filled onto the 5-minute grid with
  the engine's own rule (last value per bucket).
- Forecast origins: every 12th grid step (hourly) with ≥ 288 points of history
  before it; context = the last 512 points strictly before/at the origin
  (the engine's window). Horizons h ∈ {1, 3, 6, 12, 24} steps (5 min – 2 h),
  the engine's range. An origin is used only if the price h steps later
  exists. Only prices at or before the origin are visible to either forecaster.

## Statistics

- **Primary**: mean over all (market, origin, horizon) of
  `bandLoss(candidate) − bandLoss(baseline)`, where bandLoss is the mean
  pinball loss at τ = 0.1, 0.5, 0.9 in price units. The q50 term is identical
  for both, so this is the 10%/90% pinball difference ÷ 3. 95% interval: the
  wider of a cluster bootstrap over **events** (Gamma event id; markets of one
  event move together) and one over **UTC days**, 2,000 resamples, seed 11.
- **Secondary**, per horizon, no test: coverage of [q10, q90] with edges
  inside (target 0.80), mean width, and the pinball difference.
- One candidate, one primary test: no multiple-testing correction is needed
  and none is claimed. Per-horizon numbers are descriptive.

## Verdict rule

- **Adopt** (make it the fallback in `intel/forecast.ts`) only if the primary
  interval is entirely below zero **and** the candidate's pooled coverage is
  at least as close to 0.80 as the baseline's.
- Otherwise **null**: the function may stay in `core` as a named alternative
  with its measured result, but nothing in the engine calls it.
- Known limits, stated in advance: one week, the 100 busiest markets (sports
  heavy on a Monday), prices are bucket closes rather than executable quotes,
  and the same week supplies context and targets (walk-forward, never
  future-visible). This measures band honesty, not trading profit; it changes
  no gate threshold and places no order.
