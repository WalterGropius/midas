# Two TimesFM leads, confirmatory test, 2026-12-21: results

Verdict: **both leads pass the test fixed in `PREREG-leads.md`** (committed and pushed before
any price from this window was fetched). Read the caveats before believing the size.

Fresh window 2026-11-24 00:00 to 2026-12-08 00:00 UTC, 211 markets in 103 events, 2,954
forecast moments, none of it in PR #73's window. TimesFM 2.5 `ctx2048` against the log-odds
random walk. Negative = the candidate is better. CPU only (no Modal in this session); the
forecasts come from the same `TimesFMRuntime` code Modal runs.

| | n (markets, events, days) | pinball loss vs random walk | Holm interval, by event | 95% by event | 95% by market | 95% by day | log-odds space (95% by event) | passes |
|---|---|---|---|---|---|---|---|---|
| A: TimesFM at 5 minutes | 2,954 (211, 103, 14) | -15.2% | [-35.9%, -4.5%] at 97.5% | [-32.8%, -5.2%] | [-31.5%, -5.6%] | [-22.9%, -7.6%] | -18.1% [-40.9%, -6.5%] | yes |
| B: TimesFM width around the last price, 30 and 120 minutes | 5,908 (211, 103, 14) | -9.6% | [-16.0%, -4.7%] at 95.0% | [-16.0%, -4.7%] | [-15.0%, -5.2%] | [-13.0%, -6.5%] | -10.9% [-17.1%, -6.5%] | yes |

Both bootstrap p-values are at the floor of 10,000 resamples (0.0001). `leads/leads-n14.json`
has every number, `leads/markets.txt` the markets with their event ids.

## What this does and does not show

Everything in this section was looked at after the test and is exploratory.

- **The effects are about four times the size of the leads they confirm** (-15.2% against
  -3.2%, -9.6% against -2.3%). A confirmation that much larger than its lead says the two
  samples differ, not that the lead was underestimated.
- **On this window the model's own band also beats the walk**: #73's main comparison, which
  was a null there (+1.2% [-2.0%, +5.8%]), is -9.0% [-17.6%, -3.2%] here (#73's market/day
  interval). So B is not evidence for the hybrid over the plain model on this window: the
  hybrid is 0.6 points better than the model's own band, well inside the noise.
- **The sample is quieter and has no resolutions.** The rule kept 211 markets, none of them
  closed (#73 had 17 closed among 310) and almost none within 72 hours of their end date,
  because a market has to be open today to be in the "busiest today" list and no market
  closed inside the window had two days of prices. The price was unchanged after 2 hours in
  55% of moments (44% in #73). The busier half of markets shows no demonstrated edge:
  -3.5% [-9.5%, +2.2%].
- **Most of the gain is the walk being too wide, not the model knowing where the price goes.**
  The walk covers 88% where it aims for 80%, with a half-width of 1.45 points against the
  model's 0.82. Against a walk whose width is fitted to 80% on the first half of the days the
  model has no demonstrated edge: -3.3% [-11.5%, +1.8%]. Where the price did not move the
  hybrid wins by -50% [-68%, -37%]; where it moved, by -4.8% [-10.6%, -0.2%]. For A: -23.8%
  [-36.8%, -12.6%] unchanged, -12.0% [-35.8%, +0.5%] moved.
- A cheaper thing than TimesFM may give the same gain: a narrower random walk. Not tested
  as a pre-registered comparison; it is the obvious next one.

## What changes

- The trade gate's default band does not change. It stays on the random walk until a
  candidate beats it on live, scored `path_band` rows.
- B is wired behind `MIDAS_BAND_HYBRID` (off by default): when on, the hybrid is sampled and
  scored in `path_band` as the gate's candidate. It still has to earn the gate there.
- A is not wired. The engine samples bands at 30 and 120 minutes and the gate reads those; a
  5-minute band has no consumer yet.

## Deviations from the brief

- "At least 7 new days ending today" was not possible without overlap: #73's window runs to
  today. The 14 days before it were used; this was written in the pre-registration.
- The pre-registered rule produced no closed markets. Reported as is; no second window was
  drawn.
