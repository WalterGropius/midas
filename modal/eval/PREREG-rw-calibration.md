# A calibrated random walk as the gate's band: a test fixed before any new data was fetched

Written 2026-12-21, about 21:40 UTC, on branch `wave-1-rw-calibration` (base
`wave-1-timesfm-leads`). At this point no price from either window below has been downloaded,
nothing has been fitted and nothing scored. Done so far: PR #73's and #94's results were read,
and torch/timesfm are being installed.

## Why

In #73 and #94 the log-odds random walk's 10-90% band covered 88-90% where it aims for 80%.
TimesFM's band and the hybrid beat it on pinball loss in #94, but against a walk refitted to
80% the model showed no demonstrated edge (-3.3% [-11.5%, +1.8%], exploratory). Hypothesis:
**a narrower random walk captures most of that gain with no model.**

## Data (fixed)

5-minute Polymarket prices from `data-api.polymarket.com/v2/prices-history`, two blocks, both
new: no forecast moment, history point or scored outcome of either lies in #73's window
(2026-12-08 to 2026-12-21) or #94's (2026-11-24 to 2026-12-08).

- **Fitting block**: 2026-10-27 00:00 to 2026-11-10 00:00 UTC. Scales are fitted here and
  nowhere else.
- **Evaluation block**: 2026-11-10 00:00 to 2026-11-24 00:00 UTC. Nothing is fitted here. It
  comes after the fitting block, so every fitted number is point-in-time for every scored moment.
- Markets, for each block separately: `fetch` in `band_eval.py` unchanged with `BAND_WINDOW`
  set to the block (the 320 busiest open non-game markets by 24-hour volume today, plus up to
  300 closed non-game markets with an end date from 4 days after the block's start to 4 hours
  after its end; kept with at least 576 real 5-minute prices in the block). Known limits as in
  #73/#94: "busiest today" is hindsight (it picks markets, not directions, and every candidate
  sees the same ones); #94 found the rule yields a quiet sample with few or no closed markets,
  and older blocks will keep fewer markets.
- Forecast moments, outcomes, staleness rule, 14 moments per market: `cases()` unchanged.
- If the fitting block cannot be served or yields fewer than 500 moments or 20 events, the
  scales are fitted on #94's window instead (2026-11-24 to 2026-12-08: already seen, used for
  fitting only, and then *after* the evaluation block, which is said in the result). If the
  evaluation block yields fewer than 200 moments, 8 events or 5 days, the test is reported as
  not run. No other window is drawn after seeing data.

## Candidates

All bands are q10/q50/q90 at 30 and 120 minutes (the two horizons the engine samples and the
gate reads). Every walk has its median on the last price. "Scaling by k" means, in log-odds,
`q = sigmoid(l0 + k * (logit(q_R0) - l0))` with `l0` the last price's log-odds.

- **R0, current walk**: `core_math.random_walk_forecast` on the last 512 points (EWMA
  volatility, lambda 0.94, sqrt-of-time), as the engine runs it.
- **R1, one fitted scale**: R0 scaled by a single `k`, both horizons pooled.
- **R2, a scale per horizon and price bucket**: R0 scaled by `k[h][b]`, `h` in {30, 120} and
  `b` the bucket of `min(p, 1 - p)` at the forecast: [0, 0.10), [0.10, 0.30), [0.30, 0.50].
  A cell with fewer than 300 fitting moments takes its horizon's pooled scale.
- **R3, gamma = 1.5**: price variance proportional to `[p(1-p)]^1.5` instead of the log-odds
  walk's `[p(1-p)]^2`: R0 scaled by `k[h] * (4 p (1-p))^(-0.25)`, one `k` per horizon. Gamma is
  fixed at 1.5 from the SOTA document, not fitted.
- **T, TimesFM band**: `ctx2048` exactly as in #73/#94.
- **H, hybrid B**: TimesFM's width around the last price, exactly as in #94.

Fitting rule, the same for every scale: on a grid 0.20, 0.21, ... 1.50, the **smallest** `k`
whose band covers at least 80% of the fitting block's outcomes in its cell (coverage counted
as in `compare`: q10 <= y <= q90 after clipping). If none reaches 80%, `k = 1.50`. Fitted
scales are written to `results/rw-calibration/fit.json` and committed **before** the
evaluation block is fetched.

## Comparisons, metric, interval

Metric as in #94: mean pinball loss of q10/q50/q90 in price space (`band_loss`), paired
difference as a percentage of the reference's loss, 30 and 120 minutes pooled; negative = the
first named is better. Log-odds space is reported and never decides.

1. **Primary: R1 against R0.**
2. R2 against R0.
3. R3 against R0.
4. T against R1 (does TimesFM add anything beyond the calibrated walk?).
5. H against R1.

Cluster bootstrap over **events** (Gamma event id; a market without one is its own cluster),
10,000 resamples, seed 11, percentile interval of the ratio-of-sums mean. **Holm** over the
five at a family level of 5% two-sided: two-sided bootstrap p-values in ascending order are
compared with 0.05/5, 0.05/4, ... 0.05; the i-th smallest gets an interval at level
`1 - 0.05/(5 - i + 1)` and fails if any before it failed. A comparison that cannot be run
(TimesFM not installable or not finished on this machine's CPU within the session) stays in
the family as a failure, reported as "not run". Also reported, not deciding: plain 95%
intervals by event, by market and by day; R2 against R1 and R3 against R1; and for every
candidate n, loss, mean half-width and **coverage at each horizon**.

## Decision

- R1 **passes** if (a) its Holm interval's upper bound is below zero on at least 200 scored
  moments, 8 events and 5 days, **and** (b) its coverage on the evaluation block is at least
  77% at 30 minutes and at 120 minutes. (b) is the guard against narrowing without evidence:
  a narrower band lets more trades through the gate, so a walk that wins on pinball loss but
  under-covers does not pass.
- Only if R1 passes: it may be wired as the gate's fallback band behind a flag that is off by
  default (`MIDAS_RW_CALIBRATED`), with the fitted scale as configuration. The default band
  does not change whatever the result. R2 and R3 are not wired from this test even if they
  pass; they would be the next test.
- If R1 fails, nothing is wired and there are no further looks at this block to rescue it.
- "TimesFM still adds something beyond the calibrated walk" is claimed only if comparison 4 or
  5 passes. If neither passes it is reported as no demonstrated edge, not as "adds nothing".
- Anything looked at beyond this list is labelled exploratory.

## Run

`band_eval.py` as committed in #94, extended only by an `rwcal-fit` and an `rwcal` command
that compute the above. CPU only: there is no Modal access in this session, so TimesFM
forecasts come from the same `TimesFMRuntime` code Modal runs, on this machine's CPU.
