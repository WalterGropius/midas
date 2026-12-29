# Long-dated YES premium, out of time — pre-registration (#85)

Written and committed 2026-12-29, together with the code that will run,
**before any market of the period below was listed with its outcome or priced**.
Results go in `2026-12-29-premium-out-of-time.md`.

## What was looked at first

Only how far back the venue's history goes. A throwaway probe asked data-api v2
(`/v2/prices-history`, `interval=max`, `bucket_seconds=43200`) for up to six
long-lived markets in 13 one-week windows from 2023-01 to 2025-12 and printed
timestamps, point counts and fee fields: no price and no outcome. Result: the
12-hour history is complete from the first days of every market that opened
from about **January 2023** on (the 2022 markets asked for returned nothing).
The whole period below is therefore covered. Most of these markets carried no
taker fee (`feesEnabled = false`).

## The rule (unchanged from 2026-12-21)

`PREMIUM_RULE` in `packages/core/src/premium.ts`. Standalone (not neg-risk),
non-sports, outcomes literally Yes/No. Entry at the first 12-hour YES midpoint
≥ 48 h after the open; that midpoint in [0.10, 0.90]; published end date ≥ 45
days after entry; ≥ 3 distinct prices up to the entry; final volume ≥ $5,000;
not within 12 h of the close. Buy NO, hold to resolution.
Net per share = p − payout − rate·p(1−p) − half-spread, `rate` being the
market's own.

One clarification: the listing asks for a published life of ≥ 47 days (48 h +
45 days), the shortest the rule can enter; the 2026-12-21 script asked for 50.
The 50-day version is reported next to it.

## Sample

End dates **2024-01-01 → 2025-12-14** (exclusive), every resolved market Gamma
lists with final volume ≥ $500. Every market, no sampling.
`npm run backtest -- premium --from 2024-01-01 --to 2025-12-14`

## What decides

1. **Replication.** Net at a 1¢ half-spread, 95% interval, whole events
   resampled (2,000 draws, seed 42). If the interval includes zero or lies
   below it: "did not replicate", and #86 and #87 are closed as not worth
   running, their recorders not built.
2. **Drawdown switch.** 1,000 simulated accounts. Each starts on a random day
   from 2024-01-01 to 2024-12-14, runs 365 days on resampled whole events that
   keep their real dates, puts 1% of equity in each position, at most 40%
   gross (`DEFAULT_RISK`), one position per event, no limit on the number of
   positions, marked to the 12-hour midpoint twice a day, through
   `circuitBreaker` and `maxStakeUsd` as the engine uses them. If the 15%
   switch ends more than 25% of the runs: report the largest of 0.25%, 0.5%,
   1%, 2%, 3% that stays at or under 25%, or that there is none.

The two are separate. Failing (2) alone limits the size; it does not undo (1).

## Reported, deciding nothing

Net at 3¢ and gross; by entry half-year; one market per event; clustered by
entry month; at each category's fee today; markets that closed within 12 h of
entry kept in (the rule's one look at the future); unsettled markets of the
window counted as lost; entry at 7, 14 and 30 days; YES 10–30 / 30–60 / 60–90¢;
by category; return on the stake and per dollar-year locked; median holding
time of losers and winners. Switch variants: at cost, 15 positions, 100% gross.
Controls: final-volume tiers including $500–5K below the rule's floor; the same
rule on neg-risk markets, split at a sum of entry midpoints of 1.05.

At traded prices (`scripts/strategy/premium-paid.mjs`): the same entries at the
size-weighted NO price takers paid in the 24 h after entry, and those with
≥ $1,000 traded before it. If this row's interval includes zero while row 1
passes, the report says so next to the verdict; it does not change it.

## Port check

The harness is also run on the period already seen (end dates 2025-12-15 →
2026-12-14), where the review reproduced 2,520 markets / 1,308 events and
+8.26 [+5.55, +10.82]. It should land close to that. This is a test of the
port, not evidence.

## Trials

One pre-registered rule, one deciding row. Everything else is counted as
secondary in the report.
