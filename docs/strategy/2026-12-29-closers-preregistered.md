# Three questions with their answers' rules fixed in advance (2026-12-29)

Issues #88 and #89. Nothing here trades. Each recorder writes its evidence to
SpacetimeDB, a function in `packages/core` turns it into
`collecting` / `failed: …` / `passed: …`, the verdict goes once into
`strategy_trial`, and the recorder then stops by itself. The rules below were
written before the first observation; changing one means a new trial id.

## A. Can the carry reflex spot a false favourite? (#88)

- **Recorded:** every non-sports, undisputed favourite the structural scan meets
  at 95–99¢ with 2–60 days left, once, with the ask really offered at that
  moment (`shadow_candidate`, kind `carry`; the engine: `intel/carry-shadow.ts`).
- **Groups:** `verified` = a decision model puts the chance of a contested result
  at 10% or less; `not-verified` = at or above the reflex's own veto threshold;
  `unsure` = between, no headline to read, or no decision model. The built-in
  word list is never a verdict.
- **Scored:** once, from the venue's payout. Loss rate against `1 − ask`,
  interval over whole events and never narrower than Wilson with one trial per
  event.
- **Verdict** (`core/carryverify.ts`): after 300 resolved verified candidates,
  pass only if their loss rate is under half the implied one and the interval
  of the difference lies below zero; otherwise retire carry. After 7 days, stop
  if fewer than 5 a day arrive and 300 would take more than 90 days in all. The
  first day's backlog does not count towards the arrival rate, and the clock
  starts at the first answer of a real model.
- **Limits:** the reflex reads headlines and cites none, so the newest headline
  it was shown is stored as its source. "Not contested" in the news is weaker
  evidence than a primary source that says "decided".

## B. How often do structural violations open? (#89 A)

- **Recorded:** every 5 minutes for 7 days from the first scan: YES and NO
  baskets of every neg-risk event and every ladder on Polymarket, checked on
  full books (`intel/violations.ts`, `core/consistency.ts`). A violation is
  `ended` when prices agree again; no resolution ever scores one.
- **Verdict** (`core/violations.ts`): profit at depth of violations seen in two
  consecutive scans, each at its best moment, divided by the days really
  scanned. Under $20 a day, retire the arbitrage line. Under half of the window
  scanned, no verdict.
- **Limits:** the profit is an upper bound (all legs filled, whole depth, capital
  locked for as long as it takes). A new event is seen up to two hours after it
  is listed. Ladder direction is read from wording.

## C. Do listed options know more than crypto threshold markets? (#89 B)

- **Recorded:** hourly, for open BTC and ETH "above / less than $X on <date>"
  markets between 5¢ and 95¢ with a spread of 5¢ or less and 4.5 hours to 8 days
  left: three 10–90% bands for the price four hours ahead
  (`intel/options-implied.ts`, `core/implied.ts`).
- **The probability** is a call spread on Deribit's smile, skew included, with
  total variance interpolated between the two listed expiries around the
  market's end.
- **What a band means here.** Under Black dynamics a yes/no price `N(d)` with
  `T` left becomes `N((d√T + z√h) / √(T − h))` after `h`, for a standard normal
  `z`; the 10/50/90% points are `z = −1.28, 0, 1.28`. Volatility cancels, because
  the price already carries it. `options-implied` starts from the options'
  probability, `market-implied` from the market's own price, so the two bands
  differ only in their centre. Comparing against a bare price without a width
  would have let any band win by having one.
- **Verdict** (`core/optionsedge.ts`): after 21 days and 30 expired events
  (asset × expiry), the interval of the pinball-loss difference against
  `market-implied` must lie below zero, else no edge; and the share of the gap
  that the market closed by its last price before expiry must be above zero,
  else not collectable. Intervals resample events and expiry days; the wider
  one counts.
- **Limits:** the markets settle on Binance BTC/USDT at noon New York time,
  Deribit on its own USD index at 08:00 UTC. The difference is part of the gap.

## What a few live runs showed (smoke checks, not results)

| Check | When (UTC) | Found |
| - | - | - |
| Violations, one scan | 2026-12-29 20:53 | 4,776 structures (1,239 ladders with 15,883 pairs, 3,203 NO and 334 YES baskets, 43,168 tokens): 15 violated, $4.74 in total at full depth, $2.95 of it one ladder at 0.1¢ |
| Violations, engine on a throwaway database | 2026-12-29 21:05–21:20 | 3 scans in a row: 12, 16 and 13 violated structures, $4.61, $4.77 and $4.69; nearly all of them the same ones each time |
| Carry candidates, first scan, no decision model | 2026-12-29 21:06 | 89 favourites recorded, all `unsure` |
| Options, one moment | 2026-12-29 20:55 | 182 markets listed, 49 compared in 14 events: mean gap +0.04 points, mean absolute gap 0.61, median 0.51, largest 3.2 (ETH, 20 hours left) |

The first live scan reported $146.65, of which $141.87 was one false ladder:
"approval rating hit 45%" and "hit 35%" are asked in the same words for a rise and
a fall. A bare "hit" is no longer read as a direction.

**Correction to the scan of 2026-12-21.** Its "329 ladders, 1,067 pairs, 0
violations" covered deadline ladders only. The placeholder it put in place of a
number, `<n>`, contains the `<` and `>` its own wording test looked for, so every
threshold ladder read as pointing both ways and was dropped (rerun on the events of
2026-12-29: 1,637 date pairs, 0 number pairs). Thresholds were therefore first
checked on 2026-12-29: they are where 12 of the 15 violations above were, for
$4.29 of the $4.74.

## Amendment, 2026-12-29, before any window was opened

"Consecutive scans" means scans that ran one after the other. A violation still
standing after scans that never ran (a restart, a busy worker) is the same one
and counts once. The first version opened a new row after every gap, which would
have counted one standing violation again for each missed scan: with $4.70
standing, five misses a day would have turned $0.67 a day into $24.60.
