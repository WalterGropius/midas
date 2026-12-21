# Two leads from the TimesFM audit: a confirmatory test, fixed before any new data was fetched

Written 2026-12-21, about 21:10 UTC, on branch `wave-1-timesfm-leads`. At this point no price
from the window below has been downloaded, no forecast made on it and nothing scored. The only
things done so far: PR #73's results were read, and torch/timesfm were installed.

## Why

PR #73's pre-registered comparison was a null (+1.2% [-2.0%, +5.8%]). Among roughly 20
exploratory looks in its `RESULTS.md`, two had an interval below zero. Two of twenty at 95% is
about what noise gives, so each is tested once here on data #73 never saw.

## Hypotheses (two, both one-directional: the candidate has the lower loss)

Model and settings are #73's main configuration, `ctx2048`: `google/timesfm-2.5-200m-pytorch`,
log-odds input, up to 2,048 five-minute points of history, the continuous quantile head's
q10/q50/q90. The opponent in both is the engine's log-odds random walk
(`core_math.random_walk_forecast` on the last 512 points), exactly as in #73.

- **A. 5 minutes.** TimesFM's band one step (5 minutes) ahead has a lower mean pinball loss
  than the random walk's. (#73, exploratory: -3.2% [-5.7%, -0.6%].)
- **B. Hybrid.** TimesFM's band width around the last price has a lower mean pinball loss than
  the random walk's, 30 and 120 minutes pooled. The hybrid is #73's: in log-odds, the model's
  q10 and q90 shifted so its q50 lands on the last price
  (`sigmoid(logit(q) - logit(q50) + logit(last))`). (#73, exploratory: -2.3% [-4.2%, -0.1%].)

## Data (fixed)

- Polymarket 5-minute prices, **2026-11-24 00:00 to 2026-12-08 00:00 UTC** (14 days), from
  `data-api.polymarket.com/v2/prices-history`.
- No overlap with #73, whose window was 2026-12-08 00:00 to 2026-12-21 20:00 UTC: every
  forecast moment, every point of history a forecast sees and every scored outcome here is
  before 2026-12-08 00:00. Many markets will be the same ones; the days are not.
- Deviation from the brief, stated up front: it asked for at least 7 new days "ending today".
  Every day up to today is in #73's window, so new days ending today do not exist. No overlap
  wins; the fresh days are the 14 immediately before #73's.
- Markets, #73's rule moved to this window: the 320 busiest open non-game markets by 24-hour
  volume today, plus up to 300 non-game markets closed with an end date from 4 days after the
  window's start to 4 hours after its end (2026-11-28 00:00 to 2026-12-08 04:00); kept if they
  have at least 576 real 5-minute prices in the window. Known limits, same as #73: "busiest
  today" is chosen with hindsight (it picks markets, not directions, and both forecasters see
  the same ones), and markets that closed between 2026-12-08 and today are in neither list.
- Forecast moments, outcomes, staleness rule and 14 moments per market: `cases()` in
  `band_eval.py`, unchanged.

## Metric

- Primary: mean pinball loss of q10/q50/q90 in **price space** (`band_loss`), paired
  difference candidate - random walk, as a percentage of the random walk's loss. Negative =
  the candidate is better.
- Secondary, reported, never decides: the same in **log-odds space** (forecasts and outcome
  through `core_math.logit`, which clips to [0.001, 0.999]).

## Interval and multiplicity

- Cluster bootstrap over **events** (SOTA issue #75): the Gamma event id of the market; a
  market without one is its own cluster. 10,000 resamples, seed 11, percentile interval of the
  ratio-of-sums mean (`cluster_interval`).
- Two tests, **Holm** at a family level of 5% two-sided. With a two-sided bootstrap p-value
  per test, the smaller is compared with 0.025 and, only if that one passes, the larger with
  0.05. As intervals: the test with the smaller p-value gets a 97.5% interval, the other a 95%
  interval, and if the first fails the second fails with it. These are the "Holm intervals".
- Also reported, not deciding: the plain 95% event interval, and the 95% intervals clustered
  by market and by UTC day (the #73 method), so the effect of event clustering is visible.

## Decision

- A lead **passes** if its Holm interval's upper bound is below zero, on at least 200 scored
  moments, 8 events and 5 days.
- **Success** = both pass. One passing and one failing is reported as exactly that.
- A lead that passes may be wired behind a flag that is off by default. Nothing here changes
  the trade gate's default band, whatever the result: the gate stays on the random walk until
  a model earns it through `path_band` on live, scored forecasts.
- A lead that fails is dropped: no flag, no further looks at this window to rescue it.
- If the window cannot be served (the API has no 5-minute history that far back, or fewer than
  the minimum sample qualifies), the test is reported as not run, not replaced by another window
  chosen after seeing data.

## Run

`band_eval.py` as committed in #73, extended only by: the window read from `BAND_WINDOW`
(default unchanged), the event id kept at fetch, and a `leads` command that computes the two
rows above. CPU only: there is no Modal access in this session, so the forecasts come from the
same `TimesFMRuntime` code Modal runs, on this machine's CPU.
