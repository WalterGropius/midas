# Skeptic audit of wave-1 verdicts — results

2026-12-21. Re-checks were pre-registered in `PREREGISTRATION.md` (first commit
of this branch) before any re-run. Intervals are 95%.

| # | Verdict audited | Result | Before → after |
|---|---|---|---|
| 1 | **Carry (P06, #71):** no measurable edge, +0.33 pts [−0.91, +1.20] | **Correct.** Re-run from scratch reproduces it to the digit; no variant shows an edge | +0.33 → +0.33 (4,182 markets / 979 events / 119 losses) |
| 2 | **P19 (#57):** the 15% stop ends 91–100% of runs | **Reproduces, but the best case is overstated**: the simulation leaves out the engine's default 20% per-strategy caps | best case 90.9% [90.0, 91.8] → 77.5% [76.2, 78.8]; no-edge 99.0% → 95.4%; losing 100% → 99.5% |
| 3 | **YES-only stream** (known bug) | **Fixed, with tests.** The gap is far larger than the reported ~10% | NO-token share of trades: 40% ± 8 (n = 155 Yes/No) and 52% (n = 994 two-outcome), not 10% |
| 4 | **P08 coach (#60)** | **Bug fixed** (predates #60): thresholds of `news.relevance` / `news.urgency` were retuned from the outcomes they let through | not re-measured: no trial rows here |
| 5 | **P17 report (#64)** | **Bug fixed:** scoreboard `measured` rows counted as reverted trials | one kept rewrite read "1 kept, 2 reverted" → "1 kept, 0 reverted" |
| 6 | **P15 feeds (#63)** | **Two bugs fixed.** No lag number was ever posted, so there is none to confirm | Bank of England feed today: 3 of 50 distinct items dropped as copies; the fixed rule keeps them in a test (live feed not re-polled) |
| 7 | **P11 equities (#58)** | **One bug fixed, one reported** | a failed benchmark fetch froze a signal without an excess return → it now waits |
| 8 | **P10 fitness (#59)** | **Code correct; one number is negative by construction** | not changed (needs a column) |
| 9 | **P05 shadow book** (branch) | **Bugs found, not fixed here** (branch is not in wave-1) | tonight's net is per market-hour, not per market-day (×24) |
| 10 | Price history, Gamma paging | **Correct** | — |
| 11 | Readiness gate, one observation per market | **Correct; not touched** | — |
| 12 | Timestamps (#40) | Trade prints now carry venue time; the rest is as #40 says | — |

## 1. Carry — the verdict stands

Re-run with P06's own code on a fresh download (2025-12-15 → 2026-12-14,
$500 floor, 12,002 sampled, 131 without history, 11,871 replayed), with one row
per entry dumped (`carry-dump.ts.txt`) and re-analysed (`carry-recheck.mjs`).

| check (pre-registered) | n / events | edge, points |
|---|---|---|
| as published | 4,182 / 979 | **+0.33**; published interval [−0.91, +1.20] is the wider Wilson one, plain event bootstrap gives [−0.28, +0.90] |
| each event counted once | 978 | +0.09 [−0.73, +0.82] |
| half-spread 0.5¢ instead of 0.25¢ | 4,179 / 978 | +0.08 [−0.53, +0.65] |
| half-spread 1¢ | 4,179 / 978 | −0.42 [−1.03, +0.15] |
| entry ≥ 24 h before close | 4,123 / 966 | +0.30 [−0.31, +0.87] |
| YES favourites | 634 / 290 | −0.65 [−3.17, +1.35] |
| NO favourites | 3,545 / 922 | +0.51 [−0.07, +1.04] |
| **what carry would trade** (live screen, one per event, after fee, % of stake) | 402 | +0.20 [−1.53, +1.74], 11 losses |
| same without the fee-free rule, fee paid | 978 | −0.07 [−1.22, +1.00], 30 losses |

- **Resolutions are read correctly.** `fromGamma` takes a fraction only when
  `umaResolutionStatus` is `resolved`. The sample holds 4 markets at 0.5; none
  is an entry.
- **No look-ahead.** A 12-hour history point is the price at its stamp: of 12
  buckets whose price moved ≥ 0.5¢, 12 matched the 1-minute price at the stamp
  and 0 the price at the bucket's end. No entry is after the end date or at/after close.
- **Clustering** is by event, and the published interval is the conservative one.
- **Loser:** NO favourites come closest (+0.51, lower bound −0.07). It was not
  pre-registered as a hypothesis and is one of eight cuts; it is not an edge.
- **Not checkable:** the disputed-market filter (no status history), real
  spreads of small markets (0.25¢ is today's median on busy ones — this
  flatters the result), order-book depth.
- **`screenCarry` is a fee filter, not an edge test.** It assumes win
  probability = price + 0.005 and requires 0.005 after the fee. On a grid of
  81 prices from 95¢ to 99¢: fee 0 passes 81/81, fee 0.0001 passes 0/81. The
  price never matters. 63% of the favourites in the sample charged a fee. This
  is a gate and is **not changed**: the measured edge gives no ground for a
  different number.

## 2. P19 — real for a losing or edgeless system, overstated for the best case

Reproduced with seed 20261221, 4,000 paths (`p19/build.mjs`, `p19/audit.ts`).
Drawdown is measured as the engine does (`circuitBreaker`, high-water mark,
0.15). Stakes average 2.4% of equity, max 3.0% — the real `maxPositionPct`.
The simulation's variance agrees with an analytic random walk for its own
inputs. What it omits is `DEFAULT_STRATEGY_CAPS` (20% each for reaction and
value, on by default). By the pre-registered rule (> 10 points), the
best-case "91%" is an artefact of that omission; the other two are not.

| scenario | as merged | with the default caps | caps + 0.5 trades/day | caps + 60-day holds |
|---|---|---|---|---|
| losing | 100.0% | 99.5% [99.3, 99.7] | 80.7% | 86.3% |
| no edge | 99.0% | 95.4% [94.7, 96.0] | 62.5% | 60.5% |
| edge (w* = 0.10) | 90.9% | **77.5% [76.2, 78.8]** | 42.4% [40.9, 43.9] | 27.2% [25.8, 28.6] |

The trade rate (2.5 a day) and holding time (15 days) are assumptions, not
measurements, and the answer depends on them more than on anything else.
Things that push the real rate **up**: the simulation holds open positions at
cost while the engine marks at the bid, checks the stop only when a trade
arrives, and treats markets as independent. The explainer is not edited here
(its video would need re-rendering); the sim patch is three lines.
The underlying tension is real: at 3% stakes a 15% stop is five net losses.

## 3. Both tokens on the stream

A trade prints once, on the token the taker traded (0 of 1,000 public trades
and 0 of 23 stream trades appeared on both). The hub now subscribes to both
tokens, restates NO prints in YES terms, counts a mirrored print once, keeps
quotes on the YES book and stamps prints with the venue's time
(`market/tape.ts`, 8 tests). Paper resting orders were therefore seeing about
half the tape, not 90%. Still open: a paper resting **SELL** fills only on a
cross, never from the tape.

## 4–9. The rest

These come from read-only audit passes over each PR's code; the fixes were
applied and tested here, the P19 numbers were re-run here, and the items
marked "reported" were not independently re-measured.

- **P08:** `coachReflexes` read the calibrator table directly, so the two
  selection-biased gates were tuned in a space the live reflex does not use;
  a fitted calibrator squeezed samples into 0.18–0.20, where any "better"
  threshold opens or shuts the news gate. Fixed; those two are never retuned.
- **P15:** (a) a recurring release months later was dropped as a copy;
  (b) ingest's second dedupe merged "by 25" with "by 50" and remembered titles
  before storing them. Fixed. Reported only: date-only feeds (`eu:press`, some
  `ecb:press`) read as 15 h late and are then dropped as stale.
- **P11:** with Alpaca keys set, `dailyBars` bypasses the source chain (no
  stale check) — reported, not changed. A ticker delisted inside the horizon
  is never scored (survivorship, size unknown).
- **P10:** sign, orientation, baseline, point-in-time and the held-out split
  are right. On unresolved markets the truth is the price two hours later, so
  a forecaster who is right against an unmoved market scores negative (true
  0.6 vs market 0.4: −0.081 nats now, +0.081 at resolution). Fitness on
  unresolved markets is not evidence of no skill. Separating the two needs a
  `resolved` flag on the stored case — **a column; stopped here.**
- **P05:** has its own two-token stream, so it does not inherit bug 3.
  Found: a quote crossed without a print never fills (misses the most adverse
  fills, net too high); the inventory mark ignores the exit fee (net too
  high); `netPerMarketDay` divides by rows, so a one-hour run reports per
  market-hour; a reward minute is lost when two ticks share a minute. One
  hour on ≤ 8 markets cannot give a verdict either way; ~250 market-days can.
- **Readiness:** one observation per market holds. To know: a perfectly
  calibrated forecaster passes ECE ≤ 0.05 only 27% of the time at 300 markets;
  siblings of one event count as independent; the benchmark quote may be up
  to 5 minutes old. All three fail closed or lean the model's way; nothing is loosened.

No gate was changed. Nothing under `spacetimedb/src` or the bindings was touched.
