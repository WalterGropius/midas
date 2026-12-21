# E1 adversarial review — attacks fixed before any of them is run

Written 2026-12-21 ~21:20 UTC, committed before the review's data is fetched.
Claim under attack (docs/strategy/2026-12-21-where-edge-could-come-from.md §3.3):
standalone non-sports Polymarket Yes/No markets, YES mid 10–90¢ at 48 h of age,
published end ≥ 45 days out, ≥ 3 prices before entry, final volume ≥ $5K; buy
NO, hold to resolution: +7.91 pts [+5.11, +10.44] net of fee and 1¢ (2,401
markets / 1,260 events).

The sample is re-fetched with the author's selection (`fetch-resolved.mjs`
logic, end dates 2025-12-15 → 2026-12-14, published life ≥ 50 d). The 891
"explored" ids are not in the repo, so they are NOT excluded here; the first
line of the results says how far the baseline moves because of that.
Intervals: 95%, clusters resampled, 2,000 draws, seed 42, as the author's.

## Attacks, the number each produces, and what counts as damage

A1 **Survivorship of the listing.** Count markets with an end date in the
   window that the fetch could not score: still open (`closed=false`), closed
   without a 0/1 payout, 50/50 not `resolved`. Report n and share of the
   rule's population (standalone, non-sports, life ≥ 50 d, volume ≥ $5K).
   Bound: re-score with every such market counted as a full NO loss
   (payoutYes = 1) and as its last price. Damage if the worst-case bound's
   interval includes zero.
A2 **Resolution reading.** Share of scored markets whose `umaResolutionStatus`
   is not `resolved`; 50/50 payouts; edge with only `resolved` 0/1 markets.
A3 **Volume known at entry.** From the trade tape (`/v2/trades?condition=`),
   USD volume traded before the entry time. Re-score (i) all markets with no
   final-volume floor (re-fetch with floor $0 if the listing allows, else the
   lowest floor it serves), (ii) markets with ≥ $1K and ≥ $5K traded BEFORE
   entry. Damage if (ii) loses more than half the edge or includes zero.
A4 **Executability.** On a random sample of ≥ 300 rule markets (hash of event
   id), take taker trades in the 24 h after the entry timestamp:
   NO-ask proxy = size-weighted price paid by takers who BOUGHT NO (BUY NO, or
   SELL YES restated as 1 − p is a NO *bid* hit and is NOT used). Report the
   distribution of (NO price paid − (1 − mid)), the share of markets with no
   NO purchase at all in 24 h / 7 d, and re-score at the paid NO price where
   one exists. Markets with no NO purchase within 7 d count as not executable
   (dropped, with the share reported), and separately as executable at
   mid + 5¢. Also the mid's validity: |mid − size-weighted trade price in the
   12 h bucket|. The headline of this review is the edge **at the ask**.
A5 **Depth / capacity.** USD of taker NO purchases in the 7 d after entry at
   prices ≤ paid ask + 2¢ per market: median, p25, p75; total per month of
   entries. Capacity = what a taker could have bought without being more than
   the whole NO flow; stated as $ per month deployable at 25% of that flow.
A6 **Dependence.** (a) cluster by event (author's), (b) by THEME: first tag
   that is not a category word, else a normalised title stem (digits, dates
   and month names removed) — bootstrap whole themes; (c) by entry month —
   bootstrap whole months (23 clusters); (d) share of profit from the top 5
   themes and top category; edge without the top 5 themes. Damage if the
   month-clustered or theme-clustered interval includes zero.
A7 **Capital and time.** Simulate chronologically: bankroll 1, 3% of current
   equity per position (cost basis), one position per event, at most 20% of
   equity per theme and 100% deployed, entries at the ask-adjusted price,
   positions carried at cost until resolution (and, second run, marked to the
   12-h mid). Report CAGR, max drawdown, whether/when the 15% drawdown switch
   trips, return per dollar-day locked, and the same with 1% sizing.
A8 **Period split honesty.** The author's two "halves" split by END date; both
   contain entries from overlapping calendar months. Re-split by ENTRY date
   into disjoint calendar halves and by quarter. Damage if any half fails.
A9 **Literature.** Is this the known favourite–longshot / YES-premium effect,
   and is there evidence that it decayed? Cited, with dates; no new numbers.

## Verdict rule

"Survives" needs: the edge at the ask (A4, executable markets only, volume
floor known at entry from A3) has a theme-clustered 95% interval above zero,
AND the worst case of A1 does not include zero, AND A7 does not trip the 15%
switch at 3% sizing. Otherwise "does not survive", naming the attack that
broke it. Anything found that was not listed above is reported as exploratory.
No orders, no gate, no schema changes.
