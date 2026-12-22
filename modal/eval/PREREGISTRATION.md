# TimesFM band audit: what will be compared, written before any score was computed

Written 2026-12-21 20:34 UTC. At this point the data is downloaded and the model has been
run on 64 real contexts and on synthetic walks to time it and to test the plumbing
(padding, quantile columns, short series). No forecast has been scored against a real outcome.

## Data (fixed)

- Polymarket 5-minute prices, 2026-12-08 00:00 to 2026-12-21 20:00 UTC, from
  `data-api.polymarket.com/v2/prices-history`.
- Markets: the 320 busiest open non-game markets by 24-hour volume on 2026-12-21, plus up to 300
  non-game markets closed since 2026-12-12; kept if they have at least 576 real 5-minute prices
  in the window (two days). That is 310 markets. P09's exact 242 cannot be recovered: its
  script and market list were not committed.
- Forecast moments: every 2 hours on the clock, at least 128 grid points of history, the price
  at the moment no older than 10 minutes. 14 per market, evenly spread (P09 had 14 per
  market): 4,287 moments, each scored at 30 and 120 minutes.
- Outcome: the grid price 6 and 24 steps later; unscored if older than 10 minutes; a resolved
  market's outcome once its tape ends.

## Main comparison (one)

**TimesFM 2.5 with a week of context (2,048 five-minute points), log-odds input, the
continuous quantile head's q10/q50/q90, against the engine's log-odds random walk**, 30 and
120 minutes pooled. Score: mean pinball loss of the three quantiles in price space, paired;
95% interval = the wider of resampling markets and resampling days (2,000 resamples), i.e.
`compareBands` in `packages/core/src/pathscore.ts`.

- Interval wholly below zero: the model beats the random walk; propose the gate switch.
- Otherwise: no demonstrated edge; the gate stays on the random walk.

Why this configuration: the code audit found the shipped setup sound (model, transform, grid,
masks, normalization, quantile columns, alignment), so the only setting left that the official
documentation says matters is context length: 2.5 takes 16k points and the engine sends 512.

## Before / after

`shipped` (512 points, what Modal runs) on the same moments is the "before".

## Exploratory (reported whatever they show, never a reason to switch the gate)

- `raw`: prices without the log-odds transform.
- `v3`: `google/timesfm-3.0-pytorch` (non-commercial weights, so not deployable as is).
- Horizon sweep: 5, 15, 30, 60, 120, 240 minutes.
- Segments: horizon, price inside/outside 10-90c, busier/quieter half, closed markets,
  under/over 72 h to the end date, moved/unchanged.
- The model's band re-centred on the last price (width from the model, median from the walk).
- The random walk with its width rescaled to 80% coverage on the first half of the days,
  scored on the second half (a fairer opponent than the shipped, too-wide walk).
