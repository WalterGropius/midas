# The calibration rule of the live gate, and what else changed in it

Written 2026-12-29 for issues #30, #75 and #76. Code:
`packages/core/src/calibtest.ts` (the test), `cluster.ts` (intervals),
`readiness.ts` (the gate), `trials.ts` (the trial count). Every simulated
number below comes from `scripts/gate/calibration-sim.ts` (seeded; rerun it
after changing a threshold). No real paper record exists yet, so nothing here
says that MIDAS itself is calibrated.

## The question

The gate asked for a raw expected calibration error (ECE, ten bins) under
0.05. That number is above zero for a perfect forecaster too, by an amount
that depends only on how much data there is. The owner decided to replace the
rule with one that knows its sample size (#30).

## What was wrong with ECE < 0.05, measured

- **It refuses good forecasters on small samples.** With 300 independent
  markets, the smallest record the gate accepts, a perfectly calibrated
  forecaster fails it 66% of the time; with 450, 37%; with 600, 19%.
- **It lets bad ones in on large samples.** A forecaster that is 5 points too
  high or too low everywhere passes 12% of the time at 300 markets and
  45–47% at 2,000. More evidence makes the mistake likelier.
- **It cannot see dependence.** Ten markets of one event count as ten.
- **Errors cancel inside a bin.** See the real-price check below: a sample in
  which a fifth of the "prices" were not prices passed.

## The new rule

An equivalence test. The forecaster has to show that it is close to
calibrated; failing to show that it is not is not enough. All three must hold,
on one observation per market:

| Part | Asks | Rule |
|---|---|---|
| bias | does YES happen as often as forecast? | the whole 90% interval of mean(outcome − forecast) lies within ±6 points |
| slope | does 80% mean 80%? | the whole 90% interval of the logistic slope of outcome on log-odds lies within 0.65 to 1.54 (= 1/0.65) |
| error | anything the two miss (fine on average, wrong in the middle) | root-mean-square gap over equal-count bins, minus the part noise explains, at most 0.04 |

- A 90% interval inside the band is two one-sided 5% tests: a forecaster
  exactly on the edge of a band passes at most about 5% of the time at any
  sample size.
- The interval is the widest of three: markets, events and UTC days as
  clusters, with Student's t for the number of clusters. The slope's error is
  the cluster-robust (sandwich) one.
- **Too little data fails.** Few markets, forecasts that never leave 50%, all
  markets on one day: each gives an interval wider than the band, or none.
- Bins hold at least 60 markets and there are at most ten. The noise in each
  bin (its variance over its count) is subtracted before the root is taken.
- The raw ECE stays in the report and on the Record page, for information.

## How the two rules compare

Share of runs that pass, **old → new**; 3,000 runs per cell (1,000 for each of
three forecast spreads: 5–95%, 15–85%, mostly unlikely questions), so a
percentage is good to about ±2 points. "True error" is the mean distance
between forecast and truth.

**Independent markets**

| Forecaster | true error | n = 300 | n = 450 | n = 600 | n = 1000 | n = 2000 |
|---|---|---|---|---|---|---|
| calibrated | 0.000 | 34% → 30% | 63% → 61% | 81% → 77% | 98% → 94% | 100% → 100% |
| slope 0.8 | 0.033 | 17% → 9% | 34% → 20% | 44% → 28% | 68% → 46% | 90% → 65% |
| slope 1.3 | 0.041 | 16% → 15% | 27% → 26% | 35% → 32% | 54% → 40% | 74% → 37% |
| 3 points off | 0.030 | 24% → 17% | 46% → 32% | 61% → 40% | 83% → 60% | 97% → 84% |
| slope 0.7 | 0.051 | 8% → 3% | 13% → 5% | 17% → 6% | 23% → 8% | 30% → 7% |
| wave of 8 points | 0.052 | 9% → 12% | 16% → 21% | 22% → 23% | 30% → 21% | 40% → 10% |
| 5 points too high | 0.050 | 12% → 6% | 20% → 8% | 28% → 10% | 39% → 14% | 47% → 18% |
| 5 points too low | 0.050 | 12% → 5% | 20% → 7% | 27% → 10% | 37% → 13% | 45% → 17% |
| slope 0.6 (overconfident) | 0.071 | 3% → 0% | 3% → 1% | 3% → 0% | 3% → 0% | 2% → 0% |
| slope 1.6 (underconfident) | 0.073 | 1% → 1% | 1% → 1% | 1% → 0% | 0% → 0% | 0% → 0% |
| wave of 12 points | 0.078 | 2% → 4% | 2% → 4% | 2% → 3% | 2% → 1% | 1% → 0% |
| 8 points too high | 0.078 | 2% → 0% | 2% → 0% | 1% → 0% | 1% → 0% | 0% → 0% |

**Events of 1–5 markets, outcomes correlated 0.4 within an event**

| Forecaster | true error | n = 300 | n = 450 | n = 600 | n = 1000 | n = 2000 |
|---|---|---|---|---|---|---|
| calibrated | 0.000 | 31% → 10% | 57% → 33% | 77% → 55% | 96% → 86% | 100% → 99% |
| slope 0.8 | 0.033 | 16% → 3% | 30% → 11% | 42% → 20% | 65% → 40% | 88% → 61% |
| slope 1.3 | 0.041 | 14% → 5% | 26% → 15% | 34% → 23% | 50% → 34% | 70% → 34% |
| 3 points off | 0.030 | 22% → 6% | 41% → 19% | 59% → 29% | 80% → 48% | 94% → 73% |
| slope 0.7 | 0.051 | 7% → 1% | 12% → 2% | 15% → 4% | 23% → 7% | 30% → 7% |
| wave of 8 points | 0.052 | 9% → 3% | 14% → 11% | 19% → 16% | 29% → 18% | 39% → 9% |
| 5 points too high | 0.050 | 13% → 3% | 21% → 6% | 29% → 8% | 38% → 11% | 46% → 16% |
| 5 points too low | 0.050 | 13% → 3% | 22% → 6% | 29% → 8% | 37% → 10% | 47% → 16% |
| slope 0.6 (overconfident) | 0.071 | 3% → 0% | 3% → 0% | 3% → 0% | 3% → 0% | 2% → 0% |
| slope 1.6 (underconfident) | 0.073 | 1% → 0% | 1% → 0% | 1% → 1% | 1% → 0% | 0% → 0% |
| wave of 12 points | 0.078 | 2% → 1% | 2% → 2% | 1% → 2% | 2% → 0% | 1% → 0% |
| 8 points too high | 0.078 | 4% → 0% | 4% → 0% | 4% → 0% | 2% → 0% | 1% → 0% |

Reading it:

- **A calibrated forecaster** on independent markets passes as often as before
  at every size (within 5 points). On correlated markets it needs a third to a
  half more of them: the old rule did not notice that there was less evidence.
- **Materially wrong forecasters** (slope 0.6 or 1.6, 8 points off) pass at
  most 1% of the time at every size. 5 points off: 6% at 300 instead of 12%,
  at most 18% at 2,000 instead of 47%.

### Where the new rule is the more lenient one

- **Wave-shaped errors on independent markets, 300 to 600 markets.** Take a
  forecaster that is right on average and in slope, but too low and too high
  by turns, twice between 0 and 1. With waves of 8 points it passes 12–23%
  instead of 9–22%; with waves of 12 points 3–4% instead of 2%. With
  correlated markets, or from 1,000 markets on, the new rule is the stricter
  one. A tighter cap would remove this and refuse more calibrated forecasters;
  it was not worth it for a shape nobody has seen here.
- Nowhere else in the table by more than the simulation's own error.

### Where it is the stricter one, at a cost

- **Mildly wrong forecasters.** Slope 0.8, slope 1.3 or 3 points off pass
  clearly less often. That is the price of asking for proof.
- **300 markets are rarely enough, and no rule can change that.** At 300
  markets the bias is known to about ±2.5 points (one standard error), so 0
  and 5 points are two standard errors apart. A test of the bias that refuses
  a 5-point error 95% of the time passes a perfect forecaster at most about
  30% of the time. The request behind #30, "a calibrated forecaster passes at a
  few hundred markets", therefore holds only in part: 30% at 300, 61% at
  450, 77% at 600, 94% at 1,000 independent markets. The minimum of
  300 stays as a floor; expect to need 600 to 1,000.

### How the thresholds were chosen

A grid of 75 combinations (bias band 5–7 points, slope band 0.6–0.7, cap
0.03–0.05) was scored on a separate run of the simulation (400 runs per cell),
looking for the highest pass rate of the calibrated forecaster among rules
that let the materially wrong ones through no more often than the old rule
did. The bias band is the choice that matters (slope 0.65–1.54, cap 0.04,
independent markets, n = 300 / 450 / 600 / 1,000 / 2,000):

| Bias band | calibrated passes | 5 points off passes | old rule, 5 points off |
|---|---|---|---|
| ±5 points | 11 / 42 / 63 / 90 / 99% | 2 / 3 / 4 / 4 / 5% | 12 / 21 / 27 / 39 / 47% |
| **±6 points** | 31 / 61 / 77 / 94 / 100% | 6 / 9 / 9 / 14 / 18% | same |
| ±7 points | 46 / 72 / 81 / 95 / 100% | 11 / 18 / 20 / 27 / 21% | same |

±6 keeps the old rule's pass rate for a calibrated forecaster and at least
halves it for one that is 5 points off. ±7 would open the gate somewhat
earlier by giving back most of that; ±5 would keep a good forecaster out at
300 markets nine times in ten. The cap was set at 0.04 rather than 0.045 to
shrink the wave-shaped exception. These are choices on simulated forecasters,
not measurements of ours.

## A check on real outcomes: the market price as the forecaster

Polymarket markets resolved between 2026-08-01 and 2026-12-14 (no games, at
least $1,000 traded, fetched 2026-12-29 with
`scripts/strategy/fetch-resolved.mjs`: 6,009 markets). Forecast = the last
12-hourly midpoint a week before the published end date, when it was 5–95%.

| Sample | markets / events / days | bias, points | slope | error beyond noise | raw ECE | old | new |
|---|---|---|---|---|---|---|---|
| all | 1,856 / 504 / 105 | −4.2 [−7.1, −1.4] | 0.96 [0.86, 1.07] | 0.090 | 0.047 | passes | **refuses** |
| without prices of 49–51% | 1,390 / 424 / 102 | −0.9 [−2.7, +0.9] | 1.04 [0.93, 1.16] | 0.000 | 0.026 | passes | passes |

A quarter of the sample sits at 49–51%. Those are midpoints of books nobody
quotes, not forecasts: the ones at 49.5¢ resolved YES 22% of the time. The old
rule passed the sample with them in it; the new one does not. The second row was
added after seeing the first, so it is a description, not a test. Drawing
whole events from it until there are n markets, old and new rule pass 39% and
39% at 300, 64% and 70% at 450, 86% and 85% at 600: on real, clustered
outcomes of a forecaster that looks well calibrated, the new rule is no harder
to pass than the old one.

This also means that **a benchmark price can be a placeholder**. The gate asks
the model to beat the market price, and beating an unquoted 50% is easy.
`market:resolution` is sampled from a fresh book but its spread is not
checked.

## Clusters (#75)

Every interval of the gate (Brier difference, PnL, calibration), of the
backtests and of the ratchet is now the widest of resampling markets, events
and UTC days. Markets stay in because outcomes of one event can cancel (one of
ten candidates wins), which makes the event interval the *narrower* one; with
the maximum the change can only make an interval wider. New floors: the
forecasts and the trades must each come from at least 20 events and 5 days,
because resampling a handful of clusters returns those clusters.

The gate's verdict on a **seeded** record (there is no real one; `--seeded`:
600 resolved markets in 60 events, 240 trades, outcomes and luck shared within
an event):

| Judged by | clusters (forecasts / trades) | Brier difference, 95% bound | PnL per market, 5% bound | refused because |
|---|---|---|---|---|
| market, ECE < 0.05 (before) | 600 / 240 | −0.0013 | **+$0.42** | ECE 0.067 > 0.05 |
| widest of market, event and day (now) | 60 / 60 | −0.0013 | **−$0.15** | bias −5.6 points [−10.8, −0.4]; error 0.048; paper PnL interval includes zero |

The PnL rule passed before and does not now: 240 trades were 60 bets. The
Brier bound does not move because the difference between two forecasts on one
market barely depends on the event.

On real data, the carry band's win rate minus price on the same 6,009 markets
(first time a side could be bought at 95–99¢; half-spread 0.5¢; before fees;
2,464 entries, 686 events, 179 days): −0.71 points, 95% interval
[−1.53, +0.05] by market, [−1.70, +0.21] by event, [−1.79, +0.21] by day.

## Counting trials (#76)

Trial k of a family is judged at p ≤ 0.05 / (k (k + 1)), one-sided; m variants
tried together at 0.05 / ((k₀ + 1)(k₀ + m + 1)) after k₀ earlier ones. The
thresholds add up to 5% however long the family runs. A first trial has to do
what it always had to: a 95% interval above zero (p ≤ 0.025).

Measured on 2,000 simulated searches of 50 variants without any edge (30
held-out cases each, normal noise, `ratchetAccept`):

| Rule | variants promoted per search | searches that promote something |
|---|---|---|
| each judged alone at 95% (before) | 3.1 | 96% |
| 0.05 / k (Bonferroni with the count so far) | – | 19% |
| 0.05 / (k (k + 1)) (now) | – | 4.6% |

Plain Bonferroni against a growing count does not hold the 5%, because its
thresholds add up without limit; that is why the stricter series is used.

The cost: on 30 held-out cases the mean improvement has to be 0.37 standard
deviations on the first try, 0.67 on the tenth and 0.88 on the fiftieth (t =
2.05, 3.70, 4.85). A search that has run for months needs a larger held-out
set, not a new family name. A search starts with
`docs/research/PREREGISTRATION-TEMPLATE.md`.
