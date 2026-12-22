# A calibrated random walk as the gate's band, 2026-12-21: results

Verdict: **the calibrated walk does not pass the test fixed in `PREREG-rw-calibration.md`.**
It has the lower pinball loss (-6.3%, Holm interval [-12.9%, -2.0%]) but covers 76.3% at 120
minutes, under the 77% guard that was written down beforehand. Nothing is wired; no flag; the
gate's band is unchanged. TimesFM's own band shows no demonstrated edge over the calibrated
walk (-0.1% [-4.2%, +4.2%]); the hybrid has a small one (-2.3% [-4.9%, -0.1%]).

Order of events, each a pushed commit: the pre-registration (before any price was fetched),
then the scales fitted on the fitting block, then the evaluation block was fetched and scored
once. CPU only (no Modal in this session); TimesFM forecasts come from the same
`TimesFMRuntime` code Modal runs.

- Fitting block 2026-10-27 to 2026-11-10 UTC: 140 markets, 73 events, 3,920 moments.
- Evaluation block 2026-11-10 to 2026-11-24 UTC: 157 markets, 80 events, 14 days, 4,396
  scored moments (2,198 at each horizon). Neither block overlaps #73's or #94's window.
- Fitted scales (`rw-calibration/fit.json`): R1 `k = 0.44`. R2 at 30 minutes 0.20 / 0.22 /
  0.36 by price bucket, at 120 minutes 0.63 / 0.90 / 0.66. R3 0.20 at 30 minutes, 0.53 at 120.

## Every candidate

| candidate | pinball loss | half-width in points, 30 / 120 min | coverage 30 min | coverage 120 min | coverage pooled |
|---|---|---|---|---|---|
| R0, current walk | 0.00133 | 0.46 / 0.91 | 90.4% | 86.1% | 88.2% |
| R1, one fitted scale | 0.00125 | 0.20 / 0.40 | 85.4% | **76.3%** | 80.8% |
| R2, scale per horizon and price bucket | 0.00127 | 0.13 / 0.69 | 82.1% | 82.2% | 82.2% |
| R3, gamma = 1.5, scale per horizon | 0.00127 | 0.11 / 0.56 | 82.9% | 82.7% | 82.8% |
| T, TimesFM band | 0.00125 | 0.20 / 0.47 | 84.6% | 78.3% | 81.4% |
| H, hybrid B | 0.00122 | 0.20 / 0.46 | 86.3% | 79.2% | 82.7% |

n = 4,396 for every row (2,198 per horizon), 157 markets, 80 events, 14 days.

## The planned comparisons

Paired pinball loss in price space, 30 and 120 minutes pooled, negative = the first named is
better. Intervals by event, 10,000 resamples; Holm over the five.

| comparison | difference | Holm interval, by event | 95% by event | 95% by market | 95% by day | log-odds space (95% by event) | Holm |
|---|---|---|---|---|---|---|---|
| 1. R1 vs R0 (primary) | -6.3% | [-12.9%, -2.0%] at 99.00% | [-11.0%, -2.8%] | [-9.7%, -3.3%] | [-8.4%, -4.0%] | -7.2% [-10.3%, -4.8%] | below zero |
| 2. R2 vs R0 | -4.5% | [-7.7%, -2.3%] at 98.75% | [-6.9%, -2.7%] | [-6.2%, -2.9%] | [-6.0%, -3.0%] | -5.8% [-7.4%, -4.3%] | below zero |
| 3. R3 vs R0 | -4.8% | [-9.4%, -1.6%] at 98.33% | [-8.4%, -2.1%] | [-7.5%, -2.5%] | [-6.6%, -2.8%] | -3.7% [-6.0%, -2.0%] | below zero |
| 5. H vs R1 | -2.3% | [-4.9%, -0.1%] at 97.50% | [-4.6%, -0.4%] | [-4.4%, -0.3%] | [-5.2%, -0.1%] | -2.7% [-4.0%, -1.4%] | below zero |
| 4. T vs R1 | -0.1% | [-4.2%, +4.2%] at 95.00% | [-4.2%, +4.2%] | [-3.6%, +3.6%] | [-4.6%, +3.8%] | +0.8% [-2.4%, +4.0%] | includes zero |

Reported, not in the family: R2 vs R1 +1.9% [-0.2%, +4.9%], R3 vs R1 +1.5% [+0.4%, +3.1%]
(95% by event): the bucketed and gamma walks are, if anything, worse than the single scale
on pinball loss.

## The decision, by the rule

- (a) R1's Holm interval is below zero on 4,396 moments, 80 events, 14 days: met.
- (b) R1 covers at least 77% at both horizons: **not met** (85.4% at 30 minutes, 76.3% at 120).
- R1 fails. No `MIDAS_RW_CALIBRATED`, no stored scale, no further looks at this block to
  rescue it. R2 and R3 were never eligible for wiring from this test.
- Does TimesFM still add anything beyond a calibrated walk? Its own band: no demonstrated
  edge. The hybrid: yes by the rule, by 2.3% with an upper bound of -0.1%; with R1 itself
  under-covering at 120 minutes, that is a comparison against a reference that failed.

## What this does and does not show

Everything below was looked at after the test and is exploratory.

- **The hypothesis holds on loss and fails on the guard.** A walk at 0.44 of today's width
  matches TimesFM's own band on pinball loss with no model (0.00125 each). But one scale for
  both horizons is too narrow at 120 minutes: R1's coverage there is 76.3%, 95% by event
  [73.3%, 79.3%], so 80% is outside the interval. The current walk at 120 minutes: 86.1%
  [83.9%, 88.4%].
- **Coverage is a weak target on this sample, and at 30 minutes almost an empty one.** The
  price was unchanged after 30 minutes in 80% of evaluation moments and after 120 minutes in
  64%. An unchanged price is inside any band, so at 30 minutes every scale reaches 80%: the
  "smallest scale that covers 80%" hit the grid's floor (0.20) for R2's low-price bucket and
  for R3. Those 30-minute scales are an artefact of the fitting rule, not a measurement of
  volatility. R2 and R3 covering 82% at both horizons should be read with that in mind.
- **The sample is quiet and has no resolutions**, as #94's was: no closed market qualified in
  either block (a market must be open today to be in the "busiest today" list). A band that
  is right for markets that mostly sit still says little about the hours a market moves, which
  are the hours the gate matters.
- The walk's over-coverage replicates on a third and fourth window: 88.2% here, 87.7% on the
  fitting block (90.9% / 84.4%), against 88-90% in #73 and #94.
- Not tested here: `empiricalWalkForecast` in `packages/core` (the band read off the window's
  own h-step changes), which is the other no-model candidate already in the code.

## What a next test would need (not done)

- A scale per horizon at least (R1 pooled two horizons that want different scales: 0.20 vs
  0.68 on the fitting block).
- A fitting target that unchanged prices cannot satisfy: pinball loss, or coverage among
  moments where the price moved.
- A sample with resolutions and busy hours in it, or the live `path_band` rows, where the
  candidate has to earn the gate anyway.

## Deviations

- The pre-registration says "about 21:40 UTC"; its commit is stamped 21:31 UTC. The commit
  order (pre-registration, fit, evaluation) is what matters and is in the history.
- None from the plan otherwise. The fallback windows were not needed.
