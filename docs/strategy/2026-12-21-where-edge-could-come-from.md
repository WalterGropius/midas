# Where an edge could come from — strategy rethink, 2026-12-21

Written for the founder after wave 1's first measured results: carry shows no
measurable edge, TimesFM does not beat a random walk, naive reward quoting
nets ≈ 0, and the 15% drawdown switch ends most simulated runs. Two other
lanes audit those numbers. This document asks a different question: **given
what MIDAS actually is — slow (seconds to minutes), small, honest, taker by
default — where could it have an edge at all?**

Everything measured here is reproducible from `scripts/strategy/` (three
read-only scripts, no keys, no orders). Every external fact carries the date it
was checked. "H" means the primary text was read, "M" the abstract or landing
page, "L" a snippet only.

## 1. What MIDAS is, stated without flattery

| Property | Fact | Consequence |
|---|---|---|
| Latency | RSS → triage → swarm → decide is seconds to minutes | It loses every race. Anything that pays the first arrival is not for us. |
| Role | Taker; live resting orders are refused until fills reconcile | It pays the spread and the fee on every trade. |
| Fees (docs.polymarket.com/trading/fees, read 2026-12-21, H) | taker fee = shares × rate × p(1−p); rate 0.05 for sports, finance, tech, election politics, short crypto; 0.01 for other crypto, non-election politics, economics, culture, weather, mentions; **0 for geopolitics only**; makers pay 0 | At 50¢ a round trip costs 2.5¢ at the 0.05 rate before the spread. A reaction trade pays twice. |
| Maker rebates (docs, same date, H) | 0% below $200K of 30-day weighted maker volume | Not ours. Do not count them. |
| Information | Public news, public prices, public filings, LLM reading | No private information. The only informational edge available is *attention*: reading what others skim, in markets too small for professionals. |
| Capital | Hundreds to low thousands of dollars | Capacity is not a constraint — this is the one real advantage. A $300-deep market is a full position for us and a rounding error for a fund. |
| Discipline | Ground-truth scoring, point-in-time replays, gates in code | It can hold a boring position for 90 days and not cheat on the scoreboard. Most participants cannot. |

So the candidates are edges that are **slow, small-capacity, and paid for
patience or for careful reading** — not for speed, size or prediction of news.

## 2. What the literature says now (checked 2026-12-21)

- **Arbitrage is real but is a speed game, and almost none of it is
  cross-market.** Saguillo et al., arXiv 2508.03474 (Aug 2025, H): $39.6M
  extracted on Polymarket Jan 2024–Apr 2025; $10.6M single-condition, $29.0M
  inside neg-risk events, **≈ $95K combinatorial** across dependent markets.
  The top account made $2.0M over 4,049 trades.
- **Chasing "already settled" prices loses money net.** Saguillo et al.,
  arXiv 2612.13723 (2026, M): buying outcomes that look publicly decided made
  $15.3M gross and **−$23.4M net** from false positives. This is carry's
  mechanism, measured at scale, and it agrees with our carry null.
- **Takers are YES-optimistic; makers are paid for it.** Bartlett & O'Hara,
  NBER conference paper (Jul 2026, H), Kalshi, 41.6M trades: on single-name
  markets takers buy YES 60.2% of the time, 30.9% of those markets settle YES;
  makers earn 1.91¢ per contract there against 0.82¢ on broad markets. Bürgi,
  Deng & Whelan (Sept 2025, H), Kalshi: contracts ≤ 10¢ lose over 60%; makers
  buying at ≥ 50¢ earn +1.9% after fees; takers −31%.
- **On Polymarket the miscalibration sits where trading is hardest.**
  Kampakis et al., arXiv 2612.15568 (2026, M), 491K resolved markets: 7-day
  calibration error > 3 pp in the lowest-volume quartile, < 1 pp in the highest;
  taker strategies −14% to −53% after costs; passive maker profit collapses
  above ~$15 of capital. Cardozo & Rivero-Wildemauwe, arXiv 2609.12878 (2026,
  M): longshots lose 6.3¢ equal-weighted but *gain* 4.1¢ grouped by event — the
  result flips with aggregation. Walker (Princeton thesis, Apr 2026, M): prices
  compressed toward 50¢ (slope 1.11), **worse at longer horizons**.
- **Weather markets lead the public forecasts, not the reverse.** Crosier,
  arXiv 2609.23969 (2026, M): market-implied highs beat the National Blend of
  Models by ~10% RMSE. A public Kalshi backtest (k1hbles/kalshi-edge, M) lost
  2.5¢ per contract as a taker.
- **LLMs match but do not beat market prices.** Prophet Arena, arXiv
  2510.17638 (ICLR 2026, H/M): best model Brier 0.184 vs market 0.187, inside
  the interval; no model breaks even trading. LLMs are relatively better *far
  from resolution*. Prediction Arena, arXiv 2604.07355 (M): six frontier
  models, 57 live days, −16% to −31% on Kalshi.
- **Crypto thresholds vs options:** Portnaya, arXiv 2606.19517 (2026, M): 5.6 pp
  mean gap to option-implied probability, half-life ~4 h, statistically
  marginal after costs, tiny sample.
- **Cross-venue:** Gebele & Matthes, arXiv 2601.01706 (2026, M): 2–4% executable
  deviations persist on cross-listed events; Polymarket leads Kalshi (Ng et
  al., SSRN 5331995, L).
- **Equities, customer → supplier:** Pinchuk, arXiv 2301.11394 (M): insignificant
  after publication. No peer-reviewed after-cost replication since 2023 found.

The pattern across all of it: **the documented, persistent money is on the
other side of impatient YES buyers, in markets that are small, single-name and
far from resolution.** Speed edges are taken; forecasting edges are not there.

## 3. Measured today

Three tests, cheapest first. The headline: **two nulls and one pass** — no
structural arbitrage left for a taker, no tradable mid-range miscalibration,
and a long-dated YES premium of about 8 points that held on fresh data. All numbers are from Polymarket's public APIs on
2026-12-21. Intervals are 95%, resampling whole events (2,000 draws, seed 42).

### 3.1 Structural consistency, live cross-section — nothing for a taker

`scripts/strategy/scan-consistency.mjs`, 20:36 UTC. Every open event reachable
through Gamma (five orderings unioned past the ~2,000 offset cap): **7,554
events**. Candidates re-priced on books fetched at that moment.

| Structure | n | Executable after taker fees |
|---|---|---|
| Neg-risk events | 1,426 (214 exhaustive) | YES baskets: **3**, worth **$2.06 in total** at full depth (edges 0.1–0.8¢). NO baskets: **0**. |
| Ladders outside neg-risk (same question, different threshold or deadline) | 329 ladders, 1,067 ordered pairs | **0 violations.** 3 pairs within 1¢ of one, 12 within 2¢. *(Correction 2026-12-29: the script skipped every threshold ladder, so this covers deadline ladders only.)* |

Median exhaustive neg-risk event: asks sum to 1.104, bids to 0.904 — ten cents
from an arbitrage on either side, not one.

One cross-section cannot say how often a violation opens and for how long. It
does say the standing inventory is ~zero, which is what a market with fast
arbitrageurs looks like. A first version of the ladder check "found" $415: it
read "by February 28" as 2026 when the market's end date said 2027. Ordering by
the market's own end date removed every hit. That is the hard rule about not
guessing structure, demonstrated.

### 3.2 Mid-range calibration at a fixed market age — passes on paper, fails as a trade

`scripts/strategy/calibration-by-age.mjs`, rules committed (3f6e6e4) before the
sample finished downloading. Sample: resolved Yes/No markets with end dates
2026-06-15 → 2026-12-14, every third 3-day window, final volume ≥ $1,000, whole
events: 11,968 markets with history; 5,201 usable. Entry is the first 12-hour
midpoint ≥ 48 h after open and ≥ 72 h before the published end date. Net is
after the market's fee and an assumed 1¢ half-spread.

| Pre-registered rule, non-sports, price 10–90¢ | markets / events | points per share |
|---|---|---|
| Buy the favourite side, net | 3,017 / 1,095 | +2.65 [+0.98, +4.25] |
| Buy NO, net | 3,017 / 1,095 | **+3.14 [+1.49, +4.84]** |
| …price ≥ 50¢: outcome − price | 820 / 563 | −0.91 [−4.54, +2.93] |
| …price < 50¢: price − outcome | 2,197 / 876 | +5.76 [+4.05, +7.57] |

By its own verdict rule this is an edge. **It is not one.** The controls, run
after the result and therefore exploratory, locate it in prices nobody could
trade:

| Buy NO, gross, same sample | markets / events | points |
|---|---|---|
| final volume < $5K | 1,320 / 604 | +8.34 [+5.94, +10.72] |
| $5K–50K | 1,223 / 591 | +2.16 [−0.13, +4.54] |
| ≥ $50K | 474 / 241 | −0.54 [−5.62, +4.31] |
| neg-risk groups whose midpoints sum > 1.05 | 759 / 151 | +12.63 [+10.23, +15.22] |
| neg-risk groups whose midpoints sum ≤ 1.05 | 640 / 220 | +1.83 [+0.16, +3.63] |
| **clean subset** (≥ $5K, ≥ 3 prices before entry, standalone or coherent group) | 1,148 / 530 | **+0.39 [−2.21, +3.09]**, net −0.84 [−3.43, +1.86] |

A 12-hour "midpoint" of a book quoted 5¢ bid / 80¢ ask is 42¢, and the market
resolves NO. One in ten sampled neg-risk groups had midpoints summing above
1.89. This is the same artefact Kampakis and Cardozo report from the other
side, and it is a warning for every backtest in this repo that prices entries
at a midpoint, carry included: **a midpoint is not a price unless the spread is
known.** Verdict: no tradable mid-range miscalibration shown. H-compress is not
supported even on paper for prices above 50¢.

### 3.3 Long-dated YES premium — the one slice that survived, re-tested on fresh data

Inside the clean subset one cut stood out: positions that ran more than 45
days. That cut was found by looking, and it measured the horizon to the
*closing* time, which leaks the outcome (a deadline market that resolves YES
closes early). `scripts/strategy/deadline-no.mjs` fixes the rule — standalone
non-sports Yes/No market, YES mid 10–90¢ at 48 h of age, **published** end date
≥ 45 days out, ≥ 3 prices before entry, final volume ≥ $5K, buy NO and hold —
and was committed (d834ea8) before its data was fetched. Verdict rule: net
interval at a 1¢ half-spread excludes zero in **both** fresh halves.

Fresh sample: every resolved market with an end date 2025-12-15 → 2026-12-14,
published life ≥ 50 days and final volume ≥ $5,000 (16,494 with history), minus
the 891 already seen in 3.2. 2,401 markets in 1,260 events qualify.

| Buy NO, hold to resolution | markets / events | gross | **net, 1¢ half-spread (decides)** | net, 3¢ |
|---|---|---|---|---|
| Earlier half-year (end date before 2026-06-15) | 1,534 / 821 | +9.25 [+5.42, +12.51] | **+8.18 [+4.34, +11.42]** | +6.18 [+2.34, +9.42] |
| Same half-year, windows not seen in 3.2 | 867 / 500 | +8.74 [+4.96, +12.36] | **+7.44 [+3.66, +11.05]** | +5.44 [+1.66, +9.05] |
| Both | 2,401 / 1,260 | +9.07 [+6.26, +11.62] | **+7.91 [+5.11, +10.44]** | +5.91 [+3.11, +8.44] |

Points of $1 per share. YES resolved 32.6% of the time against a mean entry
price of 41.7¢. **The pre-registered rule passes in both fresh halves.**

Checks run after that result (`deadline-no-controls.mjs`; exploratory, they
could only have weakened it):

| Check | Result (net of fee and 1¢ unless stated) |
|---|---|
| What these markets cost to trade today (231 open standalone non-sports markets, mid 10–90¢, ≥ 45 d to end, 21:06 UTC) | half-spread median 1.0¢ / p75 1.5¢ / p90 7.4¢ at $5–50K volume; 0.5¢ / 1.0¢ / 1.5¢ at $50–500K |
| Rule charged its volume tier's live p75 half-spread | +7.70 [+4.89, +10.24] |
| By final volume: $5–50K / $50–500K / ≥ $500K | +9.24 [+3.73, +13.72] / +6.46 [+3.76, +9.23] / +7.86 [+1.85, +13.16] |
| Entry at 7 / 14 / 30 days of age instead of 2 | +8.27 [+5.29, +10.87] / +8.20 [+4.56, +11.16] / +7.26 [+3.03, +10.88] |
| Without crypto | +6.94 [+3.76, +9.63] |
| YES mid 10–30¢ / 30–60¢ / 60–90¢ | +5.46 [+2.71, +7.78] / +8.03 [+3.74, +12.17] / +11.61 [+6.95, +16.41] |
| Entered 2025 H1 / 2025 H2 / 2026 H1 / 2026 H2 | +7.49 / +8.35 / +7.45 / +8.27, every interval above zero |
| By entry month | 22 of 23 months positive (worst: 2026-04, −5.7, n = 57) |
| One market per event | +9.41 [+7.12, +11.73] (1,260) |
| Return on dollars staked / per dollar-year locked | +13.3% [+8.7, +17.5] / +40.8% [+26.6, +53.3] |
| Are end dates rewritten when a market resolves YES early (which would fake this)? | No: 77.5% of YES-resolved markets closed more than 7 days before their end date; 389 of 477 "by <date>" titles match the end date within 3 days |

Secondary rows, both halves pooled: geopolitics +7.68 [+3.40, +11.70] (615,
fee-free), politics +6.69 [+2.42, +11.08] (442), culture +10.90 [+5.53,
+15.39] (302), crypto +14.02 [+8.30, +20.12] (330), tech +9.71 [+2.41, +17.17]
(225), finance +6.33 [+0.61, +12.38] (222), economics +4.22 [−6.01, +13.86]
(103). Deadline wording ("by", "before") +7.27 [+2.60, +11.40]; other wording
+8.60 [+5.84, +11.35] — the premium is about the horizon, not the phrasing.

**What this is and is not.** It is a measured, replicated mispricing of
*midpoints*: in long-dated standalone markets YES has been priced about nine
points above how often it happens, in every half-year of two years. It is
**not yet a measured trading result**:

- The entry is a midpoint. Today's spreads on such markets are 0.5–1.5¢, but
  the spread *at entry, then,* cannot be reconstructed, nor can depth.
  Break-even half-spread is 8.9¢ [6.1, 11.4] — a wide margin, not a proof.
- The $5K floor is on final volume, known only afterwards.
- Losses arrive fast and wins slowly: losers were held a median 45 days,
  winners 105. An account sees the losses first. With a 15% drawdown switch
  that matters more than the mean.
- The interval resamples events. It does not cover a regime in which many
  things happen at once (a war, a crash): every NO loses together. Two years
  without that is one draw of the regime, not 1,260 draws.
- Selection: markets whose end date was moved out of the window are missing.
- This is the fourth-or-so distinct idea tested today (see section 6); the
  pass must survive the trial count in #76.

It agrees with independent evidence: Bartlett & O'Hara's YES-optimistic
takers (60% buy YES, 31% settle YES on single-name Kalshi markets), Walker's
miscalibration growing with horizon, and the plain economics that the NO side
must lock capital for months to earn it. That is why it might persist: it is
a premium for patience and for being the unexciting side, and it is too small
per market for a fund — a $50K-volume market holds a few hundred dollars of
it.

## 4. Ranked hypotheses

Ranked by (evidence it exists) × (we can actually collect it) ÷ (time to an
answer). "Harness" names the wave-1 tables: `backtest_run` (P06, PR #71),
`shadow_quote` / `shadow_quote_day` (P05), `path_band` (P09, PR #69).

### E1 — Long-dated YES premium: be the patient NO *(top; passed 3.3)*
- **Mechanism.** Takers buy YES for the story; the NO side has to lock money
  for months, so few supply it. Price > frequency by ~9 points at 45+ days.
- **Why it might persist.** Paid for patience and capital lock-up, not speed
  or information; capacity per market is hundreds of dollars.
- **Proves or kills.** (a) Out-of-time: the same rule on end dates 2024-01 →
  2025-12-14, untouched so far — one `backtest_run` row, ~2,000 markets
  expected, **one day**. Kill if the net interval at 1¢ includes zero.
  (b) Forward, at real prices: record every qualifying market with the NO ask
  and depth from a fresh book (`opportunity` kind `premium`, paper only),
  score at resolution. Half the losers show within 45 days, so the *loss
  rate* is informative early: n ≈ 150 entries in ~3 weeks at ~8 new
  qualifying markets a day; first verdict at **60 days**, full at 120.
  Kill if the realized NO-ask cost removes more than half the gross edge, or
  if the YES rate among entries ≥ 45 days old exceeds the mean entry price.
- **Risk shape.** One cluster = one "world" (geopolitics, crypto, one
  company). 1% of bankroll per position, cluster caps as carry has, and a
  simulated run against the 15% drawdown switch before any paper size is set.

### E2 — Supply the NO side instead of taking it
- **Mechanism.** Same premium, collected as a maker: resting NO bids in those
  markets pay no fee, earn the spread, and face flow that is 60% YES-buying
  retail (Bartlett & O'Hara: makers +1.91¢/contract on single-name markets;
  Bürgi et al.: makers at ≥ 50¢ +1.9% after fees).
- **Why it might persist.** Professional makers concentrate where volume is;
  Kampakis finds passive profit only at tiny size — which is our size.
- **Test.** `shadow_quote` policy `premium-no`: one NO bid per E1 market at
  the best bid, queue position from the tape, held (never re-quoted to chase).
  Needs ≥ 300 fills over ≥ 40 markets: **3–4 weeks**. Kill if the 30-minute
  markout net of nothing (makers pay 0) is ≤ 0 with the interval below +0.5¢,
  or if fills are < 20% of quotes after 14 days (no flow to supply).
  Stays shadow: live resting orders are refused by design (#32).

### E3 — Carry only where the outcome is *verified*, scored on false positives
- **Mechanism.** Saguillo et al. 2026: buying "obviously settled" outcomes
  made $15.3M gross and lost $23.4M net. The whole edge is the false-positive
  rate. An LLM that reads the rules and the primary source could cut it — or
  could not: LLMs agree with UMA's final ruling 89.6% of the time (Wen et al.,
  arXiv 2604.15674, M), which is far too low for a 97¢ purchase.
- **Test.** No trades. For each carry candidate store the reflex's verdict and
  its cited source; at resolution compare loss rates. n ≥ 300 "verified"
  candidates, ~4–6 weeks. Kill unless verified candidates lose at less than
  half the rate the price implies, interval excluding equality. Until then
  carry stays off (it has no measured edge).

### E4 — Crypto threshold markets against option-implied probability
- **Mechanism.** A threshold market has a model-free fair value from listed
  options. Portnaya (2026): 5.6 pp mean gap, half-life ~4 h — slow enough for
  us. Our own 3.3 secondary row (crypto +14.0 [8.3, 20.1]) says the long-dated
  ones are rich in YES.
- **Test.** Shadow only: every hour store market mid, option-implied
  probability and the band in `path_band` (a third forecaster next to the
  random walk); score by the existing pinball machinery. ~40 markets × 2
  weeks ≈ 13,000 points but ~40 independent clusters; **3 weeks**. Kill if
  the option-implied forecast does not beat the market mid's own persistence
  with the interval below zero, or if the gap does not close before expiry.

### E5 — How often does a structural violation open? (cheap, probably a no)
- 3.1 found nothing standing. The only open question is frequency × duration
  at our latency. Run `scan-consistency.mjs` every 5 minutes for 7 days;
  **kill the whole arbitrage line** if executable profit at depth, for
  violations lasting ≥ 2 scans, is under $20/day. Combinatorial arbitrage was
  $95K of $39.6M even for the fast.

### Not ranked — no path to a measurable edge
- **News reaction as the core product.** RSS is late by construction; a
  reaction trade at the 0.05 rate pays 2.5¢ in fees at 50¢ plus two spreads.
  Keep it as an experiment with a stop date: restricted to fee ≤ 0.01
  categories; ended if 300 stored signals show no edge over the market sampled
  at signal time.
- **LLM fair value against liquid prices.** Parity, not superiority (Prophet
  Arena). The one place the literature favours LLMs — far from resolution — is
  E1's population: the useful experiment is an LLM *veto* on E1 entries,
  scored against outcomes, not a standalone strategy.
- **Cross-venue.** Real gaps (2–4%), but they need human-verified matching and
  capital on two venues; Polymarket leads, so Kalshi tells us nothing about
  Polymarket. Revisit only if a Kalshi account exists.
- **Weather.** The market leads the forecast models. Do not build it.

### Next tests (wave 3)

| Issue | Test | Answer in |
|---|---|---|
| #85 W3-E1 | E1 out-of-time (2024–2025) in the backtest harness; drawdown-switch simulation | 1 day |
| #86 W3-E2 | E1 forward at real NO asks, scored at resolution | 60 days first verdict |
| #87 W3-E3 | E2 held NO bid in the shadow book | 3–4 weeks (markouts) |
| #88 W3-E4 | E3 verified carry scored on false positives | 4–6 weeks |
| #89 W3-E5 | E5 violation frequency (7 days); E4 crypto vs options (3 weeks) | 1–3 weeks |

## 5. What to stop

1. **Carry as built** (unverified 95–99¢): no measured edge here, −$23.4M net
   for the people who did it at scale. Off until E3 says otherwise.
2. **TimesFM as evidence.** Keep the random-walk band as the noise gate; stop
   counting a path model as a confirmation. A challenger model (#80) should
   wait behind E1–E4: nothing suggests a better band is where money is.
3. **Building live multi-leg basket execution.** 3.1: $2.06 on the table.
4. **Reward quoting for its own sake.** Measured ≈ 0; published work puts
   passive profit at toy size. Rewards are a by-product of E2 quotes or nothing.
5. **More equities build.** The supplier link is insignificant after
   publication and nets 0.03% a year in the one replay found. Let P13 score
   what exists; add nothing.
6. **Backtests priced at a midpoint without a spread control.** 3.2 produced a
   significant, pre-registered, false edge that way. Every `backtest_run`
   should record the volume-tier and Σ-midpoint controls or say it has none.
7. **Adding strategies without counting them** (#76). Today alone: four ideas,
   ~50 rows, one survivor.
8. **Sizing anything against a 15% kill switch without simulating it first.**
   E1 loses early and wins late; the switch punishes exactly that shape.

## 6. What this document did not do

- No live order, no gate touched, nothing under `spacetimedb/src` or the
  bindings. The scripts write only to a path given on the command line.
- P06's harness (PR #71) and P05's shadow book are not merged into `wave-1`
  yet, so the tests above are standalone scripts (`fetch-resolved.mjs`,
  `calibration-by-age.mjs`, `deadline-no.mjs`, `deadline-no-controls.mjs`,
  `scan-consistency.mjs`) that copy P06's sampling
  method. Their output maps one-to-one onto a `backtest_run` row (strategy,
  params, period, markets, mean, interval, the "cannot be reconstructed" list);
  issue #85 moves the surviving test into `npm run backtest`.
- **Trials run today, for the deflation ledger (#76):** 2 pre-registered
  pooled rules (3.2), about 45 exploratory rows across category, volume,
  horizon and structure (3.2 controls), 1 pre-registered re-test with 2
  deciding rows (3.3), about 25 post-hoc control rows (3.3), 1 live scan (3.1).
  The exploratory rows decide nothing.
- Not reconstructed anywhere here: the order book, spread and depth at entry;
  the end date as first published (Gamma shows today's value); which markets
  the live scanner would have seen. A final-volume floor is known only
  afterwards.
