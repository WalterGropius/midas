# Skeptic audit of wave-1 verdicts — pre-registration

Written 2026-12-21 ~20:40 UTC, before any re-run and before reading the
backtest code or its stored results. Each re-check states what is compared,
the statistic, and what would change the verdict. Losers are reported too.

## R1 — Carry (P06, PR #71): is the edge measured on what carry would trade?
- Population: resolved Polymarket markets from the P06 data set, entries where
  the favourite's **ask** (or the best available proxy, stated) is in
  [0.95, 0.99], no sports, no disputed markets, one position per event,
  entered ≥ the screen's minimum time before resolution, at a price observed
  strictly before the outcome was known.
- Statistic: mean net return per position in points of stake
  (payout − entry − taker fee `rate·p·(1−p)` per share on entry; no exit fee
  when held to resolution), with a cluster bootstrap by event, 95% interval.
- Resolution rule: a 50/50 `outcomePrices` counts as a resolution only when
  `umaResolutionStatus` is `resolved`; otherwise the market is excluded and
  counted.
- Verdict rule: "edge" only if the interval excludes zero. If the re-run
  differs from +0.33 [−0.91, +1.20] by more than its own half-width, the
  original is called misconfigured and the cause named.
- Separately: `screenCarry`'s `price + 0.005` win-probability assumption and
  its 0.005 post-fee margin are checked as arithmetic (does any fee > 0 pass?).
  This is a gate; it is not changed here unless in its own commit with evidence.

## R2 — P19 simulation (PR #57): does a 15% drawdown stop end 91–100% of runs?
- Reproduce the published number from the published inputs (fixed seed,
  ≥ 2,000 runs, binomial 95% interval).
- Compare the simulated per-position size, concurrency, correlation and
  drawdown definition with the engine's actual limits and kill switch.
- Verdict rule: if, with the engine's own per-position limit and drawdown
  definition, the stop rate moves by more than 10 points, the published
  claim is called an artefact of the simulation's inputs.

## R3 — YES-only stream
- Count, on a sample of live public Polymarket trades, the share that prints
  on the NO token. Expected from the report: ≈ 10%.
- After the fix, a paper resting order must fill from a NO-token print
  (normalised to YES terms) exactly as from the equivalent YES print, and the
  same trade must never be counted twice.

## R4 — Pipeline
- Price history: every caller uses data-api v2 and follows the cursor; every
  Gamma `/markets` loop pages by 100.
- Timestamps: where the venue gives a time, is retrieval time stored instead?
- Readiness gate: one observation per market — checked by a test that feeds
  several forecasts for one market and expects n = 1.

## R5 — P10, P05, P15, P11, P08, P17
Read each against its code and stated method; any number that depends on a
data or config value is traced to that value. No re-run is promised here.

No gate is weakened. A gate change, if any, is its own commit with evidence.
