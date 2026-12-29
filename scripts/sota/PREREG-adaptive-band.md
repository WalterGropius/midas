# Issue #80: the adaptive walk and Chronos-3, fixed before either is run

Written 2026-12-29. At this point neither the adaptive rule nor Chronos-3 has seen a real price.
Known already and used in this design: on #97's fitting block (2026-10-27 to 2026-11-24) 80% of
prices had not moved after 30 minutes and 64% after 120, and the walk's band covered only 61% / 63%
of the moments in which the price did move, although it covers 91% / 85% of all of them.

## The acceptance rule (`acceptBand` in `packages/core/src/pathscore.ts`)

The gate may use the recalibrated band only when, on bands stored before the fact and scored on the
same cases as the raw walk (the 14 days `path_band` keeps), all of these hold:

1. at least 200 pairs, 8 events and 5 UTC days; until then the verdict is `collecting`;
2. pooled coverage between 78% and 82%;
3. coverage at least 77% at every horizon (the guard that stopped #95's single scale);
4. among moments in which the price moved, coverage at every horizon not more than 10 points below
   the raw walk's (the guard and the number of #97). Without it a horizon where most prices sit
   still can reach 80% with a band of almost no width;
5. pinball loss not worse than the raw walk: the 95% interval of the paired difference, the wider of
   resampling events and resampling days, does not reach above zero.

Rule 4 is an addition to what the issue asks. It can only keep the gate wider.

*Amended 2026-12-29, after part A was run:* rule 4 does not apply to a band that covers at least 80% of
the moved prices. A band that is simply right would otherwise fail against a raw band that is far too
wide (a synthetic case in the tests showed it). It changes no verdict measured in part A, where the
recalibrated band covered 46% and 63% of the moved prices.

## A. The adaptive rule, replayed (`scripts/sota/adaptive-band.ts`)

- Rule under test: exactly what `scorePathBands` does. One scale per horizon, shared by all markets,
  starting at 1; after each scored band `scale *= exp(0.02 * (missed - 0.2))`, clamped to 0.1..3; the
  scale multiplies the log-odds half-width of `randomWalkForecast`.
- Prices: 5-minute history of the 28 days ending at the run, for the 200 busiest open markets by
  24-hour volume (games included, as in `band-backtest.ts`) with at least 576 real points.
- Bands: every 2 hours on the clock, at 30 and 120 minutes, context the last 512 points with at least
  288 before the moment; a moment counts if the price at it and at both horizons is at most 10
  minutes old. A band is drawn with the scale known at that moment: a score is applied 3 minutes after
  its horizon, as in the engine, so the 120-minute scores arrive one round late.
- Scored on the **last 14 days**, which is what the table would hold; the first 14 days let the scale
  settle. Primary: `acceptBand` on those 14 days. All 28 days are reported too.
- Descriptive, not deciding: rates 0.005, 0.01, 0.05; floors 0.2 and 0.4; the path of the scale.

## B. Chronos-3 beside TimesFM 2.5 (`modal/eval/band_eval.py`, config `chronos3`)

- `amazon/chronos-3-base` in log-odds on the last 512 points, the model's own defaults except
  `cross_learning=False` (series in one batch must not read each other: cases lie at different times),
  `clip_nonnegative=False` and `snap_integers=False` (both would act on log-odds). CPU, float32.
- Window: the 14 days ending 2026-12-29 00:00 UTC; markets and moments by `fetch` and `cases()`,
  then an evenly spaced 60 markets with 10 moments each, because this machine needs about 3 s a
  series. TimesFM (`shipped`) and the hybrid of each model run on the same moments.
- Primary: Chronos-3 against the walk, pinball loss, both horizons pooled, 95% interval the wider of
  events and days. Secondary: Chronos-3 against TimesFM, and each model's width around the last price
  against the walk. No correction is claimed for the secondaries.
- This is a small screen. Whatever it shows, Chronos-3 reaches the gate only through the same rule as
  TimesFM: beating the walk in `path_band` on live, stored-first bands.
