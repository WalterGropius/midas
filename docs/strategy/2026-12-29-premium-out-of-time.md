# Long-dated YES premium, out of time — result (#85)

Rule, sample and kill criteria: `2026-12-29-premium-preregistration.md`,
committed with the code before the run. Numbers: `2026-12-29-premium-out-of-time.json`
(the `backtest_run` row) and the tables below. Points are cents per $1 share;
intervals are 95%, whole events resampled, 2,000 draws, seed 42. This is a
**result** on historical prices; nothing was traded.

## Verdict

1. **It replicated.** Net of fee and a 1¢ half-spread, buying NO returned
   **+7.48 [+4.46, +10.42]** on 998 markets in 743 events that had never been
   looked at (end dates 2024-01-01 → 2025-12-14). YES was priced at a mean
   39.3¢ and paid 30.9% of the time. #86 and #87 go ahead.
2. **1% a position fails the drawdown criterion, by a hair.** The 15% switch
   ended **25.1%** of 1,000 simulated years, over the 25% limit. The
   simulation's own error is about ±2.7 points, so this is "about a quarter",
   but the rule was "more than 25%" and it is applied as written. **The largest
   tested size that passes is 0.5%** (1.7% of runs).

## The deciding row and its neighbours

| | markets / events | points per share |
|---|---|---|
| **Net of fee and 1¢ (decides)** | 998 / 743 | **+7.48 [+4.46, +10.42]** |
| Net of fee and 3¢ | 998 / 743 | +5.48 [+2.46, +8.42] |
| Gross | 998 / 743 | +8.48 [+5.46, +11.42] |
| At each category's fee today (almost none paid one then) | 998 / 743 | +7.26 [+4.25, +10.20] |
| One market per event | 743 / 743 | +7.27 [+4.34, +10.27] |
| Clustered by entry month | 998 / 30 months | +7.48 [+4.40, +10.77] |
| Published life ≥ 50 days, as the first script had it | 958 / 713 | +7.51 [+4.60, +10.47] |
| Entry at 7 / 14 / 30 days of age | 905 / 769 / 543 markets | +8.64 [+5.98, +11.36] / +8.77 [+5.56, +11.79] / +9.30 [+5.73, +12.73] |
| YES 10–30¢ / 30–60¢ / 60–90¢ | 458 / 301 / 239 markets | +6.17 [+2.92, +8.93] / +8.28 [+2.59, +13.72] / +8.98 [+2.51, +15.82] |

By entry half-year: 2023 H1 +13.80 [−1.00, +50.50] (5 markets); 2023 H2 +12.61
[+4.01, +20.75] (79); 2024 H1 +2.51 [−5.93, +9.13] (138); 2024 H2 +9.69
[+5.06, +14.12] (294); 2025 H1 +8.50 [+2.67, +14.22] (374); 2025 H2 +0.24
[−9.16, +8.27] (108). Two of the six include zero, and the last one is flat.

By category (secondary): finance +21.63 [+13.09, +28.60] (67), crypto +10.86
[+4.19, +17.24] (195), geopolitics +7.61 [+2.30, +12.77] (188) and mentions
(31 markets, only 3 events) are above zero; politics +3.57 [−1.65, +8.13]
(303), economics −7.07 [−25.21, +15.38] (53), tech, culture, weather and other
are not separated from zero.

Return on the stake +12.1% [+7.3, +16.9]; per dollar-year locked +43.7%
[+26.6, +60.3]. **Losers were held a median 55 days, winners 93.**

## At prices takers paid

The review asked for this. For 988 of the 998 entries the whole taker tape was
fetched (10 were longer than 40 pages); in 776 of them somebody went long NO
within 24 hours of the entry.

| | markets / events | points per share |
|---|---|---|
| Net 1¢ at the midpoint, those 776 | 776 / 614 | +7.25 [+3.88, +10.43] |
| **Net at the size-weighted NO price paid** | 776 / 614 | **+7.41 [+4.14, +10.55]** |
| … and ≥ $1,000 had traded before the entry | 547 / 468 | +7.87 [+4.51, +11.22] |

NO was paid 0.99¢ over the midpoint at the median, 2.36¢ at p75, 5.60¢ at p90.
Unlike in the first sample, this market set had really traded by then (median
$1,474 before the entry, against $321). It does not say how much could have
been bought: size is still unknown. 21% of the markets had no such trade.

## Controls every midpoint backtest needs

| Net 1¢ | markets / events | points |
|---|---|---|
| Final volume $500–5K (below the rule's floor) | 39 / 31 | +4.55 [−8.34, +18.55] |
| $5K–50K | 287 / 213 | +6.93 [+0.94, +12.36] |
| $50K–500K | 465 / 374 | +7.92 [+3.79, +12.05] |
| over $500K | 246 / 196 | +7.31 [+1.44, +12.62] |
| Neg-risk, entry midpoints of the group sum > 1.05 | 222 / 69 | +8.78 [+3.72, +14.26] |
| Neg-risk, sum ≤ 1.05 | 440 / 187 | **−0.59 [−2.61, +1.50]** |

The edge does not come from thin markets. In neg-risk events it exists only
where the midpoints are incoherent, which is the untradable artefact found on
2026-12-21, and it is absent where they add up. The rule excludes neg-risk
markets, and should.

## The drawdown switch

One-year accounts starting on a random day of 2024, whole events resampled on
their real dates, one position per event, through the engine's own limits.

| Size | Setting | Switch fires | Drawdown median / p95 | Positions (median) |
|---|---|---|---|---|
| 0.25% | marked, 40% gross | 0.0% | 4.5% / 6.5% | 363 |
| **0.5%** | marked, 40% gross | **1.7%** | 8.0% / 13.0% | 245 |
| **1% (decides)** | marked, 40% gross | **25.1%** | 12.0% / 16.0% | 135 |
| 2% | marked, 40% gross | 60.2% | 15.1% / 18.2% | 60 |
| 3% | marked, 40% gross | 79.3% | 15.5% / 20.0% | 31 |
| 1% | held at cost, 40% gross | 25.0% | 12.0% / 16.4% | 157 |
| 1% | marked, at most 15 positions (session default) | 4.9% | 7.5% / 15.0% | 63 |
| 1% | marked, everything may be deployed | 62.9% | 15.2% / 17.7% | 245 |

Exposure decides as much as size: 1% each is fine at 15 positions and hopeless
at 100. The simulation assumes every entry fills at the midpoint plus 1¢.

## What this does not show

- Whether NO can be bought in size, or at what spread, on the day of entry:
  history has no book. That is what the forward record measures (#86).
- Selection that cannot be undone: the end date is today's, not the first one
  published; the $5,000 floor is final volume; which markets a live scanner
  would have met is unknown. No market of this window was still open or
  unruled, so nothing is missing for that reason.
- Independence from the first test in calendar time. The markets are disjoint
  (end dates before and after 2025-12-15), but entries of 2025 overlap. The
  516 markets entered before 2025 alone give +8.26 [+4.80, +11.55]
  (387 events; exploratory, computed after the result).
- A shock that makes many long shots happen at once. The interval resamples
  events; it has not seen such a year.

## How far back the history goes

data-api v2 keeps the 12-hour history of every market that opened from about
January 2023 (checked 2026-12-29 on up to six markets in each of 13 weekly
windows); markets from 2022 returned nothing. Of 3,950 markets asked for here,
2 had no history.

## Port check

On the period already seen (end dates 2025-12-15 → 2026-12-14, volume ≥
$5,000) the harness with the original 50-day life finds **2,520 markets in
1,308 events**, exactly the review's sample, at +8.30 [+5.60, +10.66] against
its +8.26 [+5.55, +10.82]. The port is faithful. With the rule's own 47 days it
is 2,662 / 1,351 and +8.63 [+5.97, +11.01]. This is not new evidence.

Two rows of that run bear on the size. The switch fires in 30.6% of runs at 1%
a position and 0.6% at 0.5% there, so 0.5% holds in both periods and 1% in
neither. And neg-risk groups whose midpoints add up lose 2.39 points
[−3.22, −1.53].

## Reproduce

```
NODE_USE_ENV_PROXY=1 npm run backtest -- premium --from 2024-01-01 --to 2025-12-14 --cache DIR --json entries.json --dry
node scripts/strategy/premium-paid.mjs entries.json --ids ids.json
NODE_USE_ENV_PROXY=1 node scripts/strategy/e1-review/fetch-trades.mjs ids.json trades.jsonl
node scripts/strategy/premium-paid.mjs entries.json --trades trades.jsonl
```

Two changes were made to the code after the pre-registration commit, neither
touching the rule: listing requests are paced (the first attempt was refused
with a 429 before any result was computed), and "each category's fee today"
is read from markets open now; the first run took it from the newest markets
of the window itself, which were free, and so repeated the deciding row.

Trials for the ledger (#76): 1 pre-registered deciding row; 12 secondary, 6
half-year, 10 category, 4 volume and 2 neg-risk rows; 8 switch settings; 3
paid-price rows; 1 exploratory split.
