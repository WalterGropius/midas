# A random-walk scale per horizon, fitted on pinball loss: a test fixed before its data exists

Written 2026-12-29, before the evaluation block starts. This is the design of issue #97 with its
open choices closed. Code: `modal/eval/rw_horizon.py`, on top of `band_eval.py` (unchanged).

What had been done when this was committed: the 5-minute prices of the fitting block were
downloaded (2026-12-29 20:44 UTC), because that grain expires after about 60 days. Only row counts
were looked at. Nothing was fitted and nothing scored. No price from the evaluation block existed.

## Why

One scale for both horizons (R1, `k = 0.44`) beat the current walk on pinball loss, -6.3%
[-12.9%, -2.0%], but covered 76.3% at 120 minutes, under its 77% guard
(`results/RESULTS-rw-calibration.md`). The two horizons want different widths, and "smallest scale
that covers 80%" is a near-empty target at 30 minutes, where 80% of prices had not moved.

## Data

- **Fitting block**, already seen, used for fitting only: 2026-10-27 00:00 to 2026-11-24 00:00
  UTC, taken as #95's two 14-day windows (split at 2026-11-10 00:00), each with the markets #95
  scored in it (`results/rw-calibration/markets-fit.txt`, 140, and `markets-eval.txt`, 157).
  `cases()` unchanged on each window, 14 moments per market and window, then pooled. All of these
  markets were open during the block and are treated as open, although some have closed since.
  A market whose history is no longer served is left out and counted.
- **Evaluation block**, forward: 2026-12-30 00:00 to 2027-01-13 00:00 UTC. Markets by `fetch`
  unchanged, on the day of the run: the 320 busiest open non-game markets by 24-hour volume plus up
  to 300 closed non-game markets with an end date from 4 days after the block's start to 4 hours
  after its end, kept with at least 576 real 5-minute prices. Moments, outcomes, staleness rule and
  14 moments per market by `cases()` unchanged.
- The evaluation runs once, no earlier than 2027-01-13 04:30 UTC and before 2027-02-27 00:00 UTC,
  when the block's first prices begin to expire. After that the test is reported as not run.
- Known limits: a holiday fortnight may be quieter than usual; "busiest on the day of the run" is
  hindsight that picks markets, not directions, and is the same for every candidate.

## Candidates

q10/q50/q90 at 30 and 120 minutes, median on the last price; scaling by `k` is in log-odds,
`q = sigmoid(l0 + k (logit(q_R0) - l0))`, as in #95.

- **R0**: the current walk, `core_math.random_walk_forecast` on the last 512 points.
- **P, primary**: `k[h]` = the value on the grid 0.20, 0.21, ... 1.50 with the lowest mean
  `band_loss` on the fitting block at horizon `h`; the smaller `k` on a tie. A fit on either edge
  of the grid is "not identified" and **P fails**, whatever the evaluation says.
- **M, secondary**: `k[h]` = the smallest grid value whose band covers at least 80% of the fitting
  block's **moved** moments at horizon `h`. Moved = the outcome differs from the last price by more
  than 1e-9. Fewer than 300 moved moments at a horizon, or a fit on either edge = not fitted, and
  comparison 2 counts as failed.
- **T**: TimesFM 2.5 `ctx2048`, and **H**: its width around the last price, both as in #94 and #95.
- **R1** (`k = 0.44`) is scored for reference only.

The scales are committed to `results/rw-horizon/fit.json` before the evaluation block starts.

## Comparisons

Mean pinball loss of q10/q50/q90 in price space, 30 and 120 minutes pooled, paired difference as a
percentage of the reference's loss; negative = the first named is better. Cluster bootstrap over
events (a market without an event is its own), 10,000 resamples, seed 11. Holm over the four at a
family level of 5% two-sided, exactly as in #95.

1. **Primary: P vs R0.** 2. M vs R0. 3. T vs P. 4. H vs P.

A comparison that cannot be run (TimesFM not installed) stays in the family as a failure.

Reported, never deciding: coverage at each horizon over all and over moved moments, mean half-width,
the share of unchanged moments, P vs R1, 95% intervals by event, by market and by day.

## Success rule

P passes only if all of these hold, on at least 200 scored moments, 8 events and 5 days:

- (a) the Holm interval of P vs R0 lies wholly below zero;
- (b) P's coverage over all moments is at least 77% at 30 minutes **and** at 120 minutes;
- (c) P's coverage over moved moments is not below R0's by more than **10 points**, at 30 minutes
  **and** at 120 minutes. The 10 points are a judgement, taken from the issue before the fit;
- (d) neither of P's scales was fitted on an edge of the grid.

With fewer moments, events or days the test is reported as not run, not as failed.

If P passes it may be wired behind a flag that is off by default; the default band does not change.
If it fails, nothing is wired and the block is not looked at again. M is never wired from this test.
"TimesFM (or the hybrid) adds something beyond a calibrated walk" is claimed only if comparison 3
(or 4) passes under Holm; otherwise it is "no demonstrated edge". Anything beyond this list is
labelled exploratory.

## Run

    python modal/eval/rw_horizon.py evaluate

Fetches the block, makes the forecasts, scores them once and writes
`results/rw-horizon/{result.json,RESULT.md,eval-cases.csv.gz}`. It refuses before 2027-01-13 04:30
UTC, after 2027-02-27, and when a result already exists. `--without-timesfm` runs it without T and
H and records both as not run.
