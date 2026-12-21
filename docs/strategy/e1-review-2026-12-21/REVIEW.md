# E1 (long-dated YES premium, buy NO) — adversarial review, 2026-12-21

Attacks were fixed in `scripts/strategy/e1-review/PREREGISTRATION.md` (commit
02ed539) before any data was fetched. Full output: `attacks.txt` here.
Reproduce: `fetch.mjs` → `analyze.mjs --emit-ids` → `fetch-trades.mjs` →
`analyze.mjs --trades` (all in `scripts/strategy/e1-review/`). Points are
cents per $1 share, net of the market's fee; intervals 95%, clusters
resampled, 2,000 draws, seed 42. Everything here is a **result** on historical
data; nothing was traded.

## Bottom line

**The mispricing survives; the trade as specified does not.**

- As a mispricing it survives every statistical attack: **+6.16 pts
  [+1.11, +11.12] at the NO price takers actually paid** in the 24 h after
  entry (233 markets / 165 events; theme-clustered [+0.54, +11.26]). With
  volume known at entry (≥ $1K traded *before* entry) and the paid price:
  +8.65 [+2.34, +13.98], n = 127 / 60 themes. That is thinner evidence than
  the claim's +7.91 [+5.11, +10.44]: the lower bound is about 1 point, not 5.
- **It fails the pre-registered account test.** At 3% of equity per position
  the 15% drawdown switch trips in every start month tested (19 of 19), and
  within three weeks in the one window where the sample is complete (entries
  from 2025-11-01: −24.4% at cost by 2025-11-21). At 1% it trips at cost
  (−17.7%) and does not when marked to the mid (−13.2%). Losses resolve in a
  median 46 days, wins in 103: a new book takes its losses first.
- **Capacity is small.** Median taker NO flow near the paid price in the 7
  days after entry is **$183 per market** (p75 $1,050). At 25% of that flow,
  ~110 qualifying markets a month: about **$16K a month deployable** capped at
  $500 a market, $31K capped at $2,000. Only 56% of markets saw any taker buy
  NO within 24 h of the entry time; 13% saw none in 7 days.

So: *survives as roughly +6 pts at the ask [+1, +11] with ≈ $15–30K a month
of capacity, at ≤ 1% sizing; does not survive at 3% sizing under the 15%
switch.* By the review's own verdict rule (all three conditions) that is
"does not survive", broken by A7.

## Verdict table

| Attack | Result | Effect on the edge |
|---|---|---|
| 0. Reproduction (explored ids not excluded — they are not in the repo) | 2,520 / 1,308: +8.26 [+5.55, +10.82]; YES 32.2% vs 41.6¢ | Reproduces the claim (2,401: +7.91) |
| A1 Survivorship | 4,713 standalone non-sports markets with end dates in the window; 23 still open, 0 closed without payout; 10 open ones pass the rule (0.4%). Counted as full losses: +8.01 [+5.44, +10.47] | None. *Not measurable:* markets whose end date was moved out of the window |
| A2 Resolution reading | All 2,520 `umaResolutionStatus = resolved`; 7 are 50/50. Only 0/1: +8.35 [+5.65, +10.85] | None |
| A3(i) Final-volume floor | $500–5K final volume: +11.87 [+8.10, +15.73] (645); floor $500: +9.00 [+6.70, +11.27] (3,165) | None — the floor does not create the edge (thinner markets look *better* at the mid, which is the midpoint artefact, not money) |
| A3(ii) Volume known at entry | Median traded before entry **$321**; 65% of rule markets had < $1K, 14% no trade at all. ≥ $1K before entry: +5.54 [−1.09, +11.94] (148) at mid + 1¢; ≥ $5K: +6.55 [−3.62, +15.48] (62) | **Damage (by the pre-registered letter):** interval includes zero; point estimate holds, sample is small. The "≥ $5K" in the claim describes a market that mostly did not exist yet at entry |
| A4 Executability | NO paid − (1 − mid): mean +0.67¢, median +1.30¢, p75 +4.14¢, p90 +7.97¢. The 12-h "mid" is off the bucket's traded price by median 1.66¢, p90 10.07¢; 31% of buckets had no trade. At the paid price: **+6.16 [+1.11, +11.12]** (same markets at mid: +6.83). First NO purchase within 7 d: +5.14 [+0.52, +9.57]; 7-d paid, else mid + 5¢: +4.54 [+0.38, +8.49] | Costs ~1–2 pts and most of the certainty; still above zero. 44% of markets not executable within 24 h |
| A5 Depth | $183 median / $1,050 p75 / $3,567 p90 per market over 7 d | Capacity ≈ $16K / month at ≤ $500 a market |
| A6 Dependence | By theme (391): [+5.73, +11.28]; by entry month (23): [+6.59, +9.91]; by category (10): [+4.84, +11.02]. Top 5 themes = 27% of profit; without them +7.37 [+4.94, +10.74]. Profit: geopolitics 27%, crypto 26%, culture 15%, politics 15%. Worst month 2026-04, −4.32 (60) | None on the mean. Largest theme "trump" has 326 markets; "iran" (137) lost 2.9 pts a market |
| A7 Capital and time | 3%: switch trips (see above). 1% marked: CAGR ≈ 50–80% on paper, max drawdown 13.2%, 465 of 2,520 entries taken — the account is capital-bound, not opportunity-bound. Profit per dollar-year locked 48–67% at the measured ask | **Breaks the 3% specification.** The return figures assume fills at size, which A5 denies beyond a small account |
| A8 Disjoint periods by entry date | 2025 H1 +7.49 [+3.57, +12.01]; 2025 H2 +8.77 [+3.21, +13.78]; 2026 H1 +8.16 [+4.53, +11.44]; 2026 H2 +7.95 [+2.35, +13.03]. By quarter: 2025 Q2 [−0.83, +13.12] and 2025 Q4 [−0.04, +15.32] touch zero | None at half-years; a single quarter is not enough to see it |
| A9 Literature | Known bias, not shown to have decayed (below) | Supports existence, not tradability |

## What the attacks turned up that the claim did not say

1. **The sample is a cohort of end dates, so its time path is lopsided.**
   Every market resolved in 2025 in this sample is an early YES (a loss);
   the short-dated winners of 2025 ended before 2025-12-15 and are absent.
   Realized points by resolution month are negative for eleven straight
   months of 2025 and then +102.7 in 2026-01. The per-market mean is
   unaffected; any *path* statistic (the author's "22 of 23 months positive"
   is by entry month and fine) must use entries from 2025-11-01 on, and late
   2026 entries flatter because their 2027-dated losers are missing.
2. **Published end dates are sometimes not the event date** (exploratory):
   five "Will X attend Dick Cheney's funeral?" markets passed the ≥ 45-day
   rule and resolved YES within three weeks at YES mids of 69–82¢. The rule
   buys NO at 18–31¢ on what are really short-fuse favourites. The author's
   60–90¢ bucket (+11.61) contains these; it is where both the largest gains
   and the fastest losses sit.
3. **The mid is a weak price at 48 hours of age.** A median $321 has traded.
   The measured ask premium is small *on average* because the error is
   two-sided (p25 −0.50¢, p90 +7.97¢), not because the book is tight.
4. My pre-registered NO-ask proxy wrongly excluded taker SELLs of YES (they
   hit the YES bid, which is the NO ask). Including them (exploratory):
   +6.54 [+1.40, +11.28] on 262 markets. No change to the verdict.
5. The trade-tape sample's baseline at the mid is +5.50 [+1.05, +9.79] (413)
   against +8.26 for the population: inside the interval, but the tape-based
   numbers should be read as "about 6, could be 1", not as 8 minus a spread.

## Literature (A9; read by a search pass on 2026-12-21, not re-derived here)

- Bartlett & O'Hara, "Adverse Selection in Prediction Markets: Evidence from
  Kalshi" (NBER conference paper, 2026-07-02): single-name takers buy YES
  60.2%, 30.9% settle YES; YES price exceeds settlement by +4.4 pp at
  mid-range prices; **makers** earn it; the gap was ≈ 0 through 2023–24 and
  grew to +10–18 pp by early 2026. Supports a YES premium; contradicts decay.
- Becker, "The Microstructure of Wealth Transfer in Prediction Markets"
  (2026-01-18), Kalshi: YES buyers −1.02%, NO buyers +0.83%; takers were
  ahead until 2024 Q2, makers since. Same direction, much smaller.
- Bürgi, Deng & Whelan, "Makers and Takers" (CESifo WP 12122, 2026-01):
  longshot bias within 10 days of close; slope fell 0.048 (2024) → 0.021
  (2025) — the one sign of decay, short-horizon.
- Page & Clemen, Economic Journal 2013 (Intrade) and Le, arXiv:2602.19520
  (2026-02): long-horizon prices are compressed toward 50% — symmetric, not
  YES-specific; Page & Clemen's gains vanish at 15–25% discount rates.
- Kampakis, Sun & Firoozye, arXiv:2612.15568 (2026-12-11), Polymarket:
  count-weighted favourites −12.3 pp, volume-weighted +6.3 pp; takers lose
  after costs. The anomaly sits in thin markets — the same warning as A3–A5.

So E1 is the documented YES-optimism / long-horizon bias, on Kalshi captured
by makers rather than takers, with no good evidence it has shrunk — and with
independent evidence that on Polymarket it lives where size cannot follow.

## What this changes for wave 3

- #85 (out-of-time) should enter at a traded NO price, not the mid, and score
  volume *before* entry; #86 (forward at real asks) is the test that matters.
- Any paper sizing for E1 starts at ≤ 1% a position and expects its losses in
  the first six weeks; a 15% switch set against a fresh book will fire.
- E2 (rest NO bids) fits the evidence better than taking: the literature's
  premium is a maker's, and A5 says the taker flow is too thin to lean on.
