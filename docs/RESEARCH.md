# Research basis

Every non-obvious choice in MIDAS traces to evidence. Full reports (with
citations, evidence grades and what could not be verified) are in
`docs/research/`:

- [`forecasting-evidence.md`](research/forecasting-evidence.md) — LLM
  forecasting, aggregation, news → market reaction, prediction-market
  efficiency, time-series foundation models, Kelly under uncertainty, LLM
  trading agents (live results).
- [`memory-evolution-harness.md`](research/memory-evolution-harness.md) —
  graph memory (HippoRAG 2, Graphiti/Zep, Mem0, A-MEM, GraphRAG, Letta),
  Karpathy's LLM Wiki and autoresearch, self-evolution (GEPA, AlphaEvolve,
  DGM, ShinkaEvolve, ACE), debate/ensembles, cascades, harness engineering.
- [`api-facts-2026-09.md`](research/api-facts-2026-09.md) — verified API
  details (Gemini, Polymarket CLOB V2, RSS feeds, TimesFM, Modal, Next.js,
  Jev, Laya) as of 2026-09-26.

## The honest headline

- LLMs have roughly reached superforecaster parity on curated questions, but
  **single LLM systems still trail liquid market prices**; combining the model
  with the market helps a little (model weight ≈0.2–0.35).
- **Live, end-to-end LLM trading has mostly lost money** (Prediction Arena:
  all six frontier models −16% to −31% on Kalshi; Alpha Arena: 4 of 6 lost).
  The one rigorous positive result came from a *deterministic* belief-to-trade
  layer: quarter Kelly, edge filters, hard caps.
- **News edges are real but decay** and liquid markets absorb news in seconds
  to minutes; an RSS pipeline should assume it is late.
- **Time-series foundation models are baselines**, not alpha, on returns.
- The best-evidenced prediction-market edge is **consistency/arbitrage**.

MIDAS is therefore built as a disciplined harness first — paper by default,
live only behind a readiness gate — with the intelligence layered on top.

## What MIDAS has measured itself

Measured 2026-12-21 and 2026-12-29 on public market data; intervals are 95%.
One effect has now held on data nobody had looked at, the long-dated YES premium;
nothing below is ready to be traded. Sources: `scripts/skeptic/RESULTS.md`,
`docs/research/2026-12-21-sota.md`, and the `backtest_run` rows a run stores.

| Question | Result | n | Verdict |
|---|---|---|---|
| Carry: buy 95–99¢ non-sports favourites, hold to resolution | +0.33 points [−0.91, +1.20] | 4,182 markets, 979 events, 119 losses | no measured edge; re-run from scratch reproduced it |
| …as carry would trade it (live screen, one per event, after fee) | +0.20% of stake [−1.53, +1.74] | 402 | no edge |
| Carry with a price floor (offer < 0.85, sold at the next bid) | −0.05% of stake [−0.50, +0.45] | 979 events | limits losses, earns nothing |
| The same floor on the midpoint | costs 3.66% [2.98, 4.38] | 979 events | never exit on a thin book's midpoint |
| Carry with resting bids, every bid filled (best case) | +0.83 points [−0.41, +1.70] | 979 events | no edge shown |
| TimesFM 2.5 band vs logit random walk (P09) | pinball −1.1% [−3.5%, +1.8%]; coverage 78% vs 88% | 6,776 forecasts, 242 markets | no edge |
| …pre-registered audit, a week of context (`modal/eval/`) | pinball +1.2% [−2.0%, +5.8%]; coverage 76.7% vs 84.2% | 8,574 scores, 4,287 moments, 310 markets | correctly configured, no edge; the gate stays on the random walk |
| …two leads from that audit, pre-registered on fresh data (CPU) | A, 5-minute horizon: −15.2% [−35.9%, −4.5%]; B, the model's width around the last price: −9.6% [−16.0%, −4.7%]; against a walk refitted to 80% coverage: −3.3% [−11.5%, +1.8%] | 211 markets, 103 events | both pass against the current random walk, but **no demonstrated edge** against a calibrated one: mostly the walk's band is too wide. B is behind `MIDAS_BAND_HYBRID`, default off; the gate is unchanged |
| …a random walk narrowed by one scale (k = 0.44), pre-registered | pinball −6.3% [−12.9%, −2.0%] against the current walk, but coverage at 120 min 76.3%, under the 77% guard; TimesFM's own band against the calibrated walk −0.1% [−4.2%, +4.2%]; hybrid B −2.3% [−4.9%, −0.1%] | 4,396 moments, 80 events, 14 days | **failed**: nothing wired, the gate's band is unchanged. Prices were unchanged after 30 min in 80% of moments, so coverage is a near-empty fitting target there |
| …exploratory: TimesFM 3.0 (non-commercial weights) | +0.4% [−2.5%, +4.5%] | same | no edge |
| Empirical-quantile band vs Gaussian √h band (pre-registered) | pinball difference −0.000011 [−0.000139, +0.000180]; coverage 85.6% vs 90.0% | 59,552 cases, 86 markets, 53 events | null; not adopted |
| Explainer scenario: share of 6-month runs ended by the 15% stop, edge case | 77.5% [76.2, 78.8] with the default strategy caps (90.9% without) | 4,000 simulated paths | a simulation, and it turns on assumed trade rate and holding time |
| …no-edge / losing cases, with caps | 95.4% [94.7, 96.0] / 99.5% [99.3, 99.7] | 4,000 paths | — |
| Share of trade prints on the NO token | 40% ± 8 and 52% | 155 and 994 markets | a YES-only stream sees about half the tape |
| Naive reward quoting (earlier replay) | ≈ 0 after adverse fills | — | no quoting until the shadow book says otherwise; it now runs and reports "insufficient data" until 250 market-days |
| Equity supply-chain and IPO rules | no result | 0 | backtests need Alpaca keys; not run |
| Structural consistency, live scan (taker) | 3 YES baskets worth $2.06 in total, 0 NO baskets, 0 violations on **deadline** ladders. The script skipped every threshold ladder (found 2026-12-29) | 7,554 open events, 214 exhaustive neg-risk events, 1,067 ladder pairs | nothing for a taker |
| …with threshold ladders, one scan 2026-12-29 20:53 UTC | 15 of 4,776 structures violated, $4.74 in total at full depth | 1,239 ladders, 3,203 NO and 334 YES baskets | a smoke check; the 7-day frequency test is running in the engine (#89) |
| Crypto thresholds against Deribit options, one moment | mean absolute gap 0.61 points, largest 3.2 | 49 markets, 14 events | a smoke check; judged after 21 days and 30 expired events |
| Mid-range calibration at 48 h of market age, buy NO | +3.14 points [+1.49, +4.84] on midpoints; clean subset +0.39 [−2.21, +3.09] gross, −0.84 net | 3,017 markets / 1,095 events; clean 1,148 / 530 | **a false pass**: it sits in untradable midpoints |
| Long-dated YES premium, buy NO and hold (two fresh half-years) | +8.18 [+4.34, +11.42] and +7.44 [+3.66, +11.05] points on **midpoints** | 1,534 markets / 821 events and 867 / 500 | a finding, **not an edge and not a strategy** (see the review in the next row) |
| …adversarial review, at the NO price takers actually paid | +6.16 points [+1.11, +11.12]; at the mid with ≥ $1K traded before entry the interval includes zero (n = 148) | 233 markets / 165 events | the mispricing survives, **the trade as specified does not**: at 3% per position the 15% drawdown switch trips in 19 of 19 start months (losses resolve in a median 46 days, wins in 103); capacity ≈ $16K a month. Next: maker-side NO and small sizing (#86, #87), not adoption. Repeated out of time below |
| A band that learns its width per horizon (2026-12-29, `research/2026-12-29-bands.md`) | pinball −3.4% [−5.0%, −1.9%] against the walk, coverage 79.8% vs 87.0%; but only 45% of prices that *moved* within 30 min, against the walk's 70% | 33,512 cases, 94 events, last 14 of 28 days | **not accepted**: it fails the moved-price rule fixed before the run |
| Chronos-3-base against the walk / against TimesFM (CPU screen) | −5.5% [−15.4%, +0.3%] / −1.3% [−5.6%, +3.1%] | 1,166 cases, 46 events | null |
| Per-horizon walk fitted on pinball (#97) | scales 0.42 at 30 min, 0.58 at 120 min; evaluation block 2026-12-30 to 2027-01-12 | 8,316 fitting moments | **pending**: one run, due from 2027-01-13; expected to fail the moved-price guard |
| Is the market price itself calibrated 48 h after opening? | Brier 0.1507 [0.1401, 0.1618], log-odds slope 0.99 [0.89, 1.12] | 1,325 events, 38 of them over $10,000 traded | rescaling the price alone gains nothing |
| ECE < 0.05 as a live gate (simulated) | a calibrated forecaster passes 34% of the time at 300 markets, one that is 5 points off still 47% at 2,000 | 3,000 runs a cell | **replaced** by an equivalence test: 30% and 18% (`research/2026-12-29-calibration-gate.md`) |
| Judging every trial alone at 95% (simulated) | 50 variants without an edge: something promoted in 96% of searches; with the trial count 4.6% | 2,000 searches | replaced by the counted bar (`core/trials.ts`) |
| Customer names in 10-K filings → tickers | 117 resolved, 0 wrong companies, 1 wrong relationship (since fixed) | 2,591 held-out filings of 2019 | usable; the trading rule on top is still untested |
| Second model family, learned weights, market weight per bucket, search source | not run | 0 | needs a model key and resolved forecasts; pre-registered in `scripts/pooling/PREREGISTRATION.md` |
| **Long-dated YES premium, out of time** (end dates 2024-01-01 to 2025-12-14, pre-registered, `strategy/2026-12-29-premium-out-of-time.md`) | buying NO: **+7.48 points [+4.46, +10.42]** net of fee and 1¢; at the NO price takers paid +7.41 [+4.14, +10.55] | 998 markets, 743 events; 776 / 614 | **replicated**. Entries of 2024 H1 and 2025 H2 include zero on their own; politics alone too |
| …the 15% drawdown switch on it (simulated) | 1% a position: 25.1% of years ended early, over the 25% limit; 0.5%: 1.7% | 1,000 simulated years | 0.5% is the largest tested size that passes; size at entry is unknown, so the engine now records real NO books (#86, #87) |
| News feeds, one live hour | 9 of 10 feeds never failed; `cnbc:top` answered 403 every time; lag measurable on 10 items (`bloomberg:markets` median 331 s, n = 6) | 118 rounds, 10 feeds | too few dated items for a lag figure |

The structural, long-dated and feed rows of 2026-12-21 come from `docs/strategy/2026-12-21-where-edge-could-come-from.md`
(with its stop list) and the P15 feed run. **A backtest priced at a midpoint
without a spread control can produce a significant, pre-registered, false
pass** — one did here, and the carry numbers above are midpoint-priced too.

Lessons that became rules: a backtest sample chosen by *final* volume selects
upsets (−1.46 points at a $10,000 floor against +0.33 at $500); eight cuts of
one sample are not eight hypotheses (NO favourites, +0.51 [−0.07, +1.04], was
not pre-registered and is not an edge); `screenCarry`'s 0.005 is a fee
filter, not an edge test. Known limits of the carry number: disputed markets
could not be filtered historically, and the 0.25¢ half-spread flatters it
(−0.42 [−1.03, +0.15] at 1¢).

## Findings → decisions → code

| Evidence | Decision | Where |
|---|---|---|
| LLMs that see the crowd do worse than a formula combining blind estimates with the crowd (Schoenegger S2) | forecasters never see the price; combination by formula | `intel/common.ts` `marketBlock`, `prompts.ts` METHOD |
| Market is the prior: 4:1 crowd:model optimal (Halawi); fitted w=0.33 (AIA) | `modelTrust` default 0.25, blend in log-odds | `core/aggregate.ts` `blendWithMarket`, `core/risk.ts` |
| 6–10 samples; log-odds trimmed mean/median; never an LLM aggregator | swarm K=6 default, trimmed log-odds pooling | `core/aggregate.ts`, `intel/swarm.ts` |
| same-model errors correlate ρ≈0.7 | one non-Gemini seat by default when a gateway key is set; weights learned per line-up | `llm/alt.ts`, `MIDAS_ALT_MODELS` |
| recalibrate before fusing; slope ≈1.5 until data; clip [0.03, 0.97] | Platt calibrator per component; default slope 1.5 | `core/calibration.ts`, `learn/calibrate.ts` |
| Pro ≫ Flash on probability (Brier 0.134 vs 0.179) | Flash for breadth/triage, Pro supervisor for contested cases (AlphaEvolve pattern) | `intel/deliberate.ts` |
| supervisor that resolves disagreements (not a free-form aggregate); no homogeneous debate | Pro sees arguments, not a vote; searches; combined at fixed weight | `intel/deliberate.ts` |
| cascade: escalate on agreement <0.6, logit SD >0.5, edge, <72 h to resolution | escalation rules + `route.escalate` reflex for borderline cases | `intel/swarm.ts` |
| trade only mid-range (0.15–0.85), ≥3 days out; never longshots <10¢ | value-strategy filters | `trade/decide.ts` |
| assume RSS is late; skip if ≥50% of the predicted move happened | reaction-strategy "already priced" gate | `trade/decide.ts` |
| edge > half-spread + fee + 2 pp; ≥70% of ensemble on the side; >1.5σ ensemble | hurdle + agreement gate | `trade/decide.ts` |
| fee = rate × p(1−p), takers only (0.05 / 0.01 / 0 by category since 2026-11-20); makers 0, rebates only from $200K of 30-day maker volume | per-market `feeRate`; post-only for value trades | `trade/executor.ts` |
| quarter Kelly; shrinking to market ≡ fractional Kelly | Kelly × 0.25 × confirmation confidence on the blended p | `core/kelly.ts`, `trade/decide.ts` |
| hard limits in code: ~2%/market, 10%/cluster, 40% gross, stop at 15% DD | defaults + presets; cluster cap; kill switch | `core/risk.ts`, `trade/portfolio.ts` |
| ≤20% of visible depth | depth cap in sizing | `trade/decide.ts` |
| consistency/arbitrage is the best-evidenced edge | YES and NO baskets over exclusive outcome sets: scanned across the busiest events, depth-walked, fee- and time-value-aware, executed on paper | `core/arb.ts`, `intel/arb.ts`, `trade/basket.ts` |
| a reaction trade exits by selling, so it pays the taker fee twice | minimum edge must survive entry and exit fees | `trade/strategies.ts` |
| TimesFM is a baseline; TimesFM-3 weights non-commercial | TimesFM 2.5 on Modal, logit space; no measured edge over the random walk (#73, #94, #95), so the gate reads the walk's band, which over-covers and is not calibrated | `modal/`, `intel/forecast.ts` |
| promote to money only after ≥300 resolved, Brier < market, calibration shown by interval, ROI CI > 0, all clustered by market, event and day | enforced readiness gate on live orders | `trade/readiness.ts` |
| HippoRAG 2: PPR damping 0.5, ≤5 specific seeds | graph retrieval | `core/graph.ts`, `memory/graph.ts` |
| Graphiti: bi-temporal edges, invalidate don't delete; point-in-time reads | `validFrom/createdAt/invalidatedAt`, `asOfMs` everywhere replays run | `spacetimedb/src/schema.ts`, `core/graph.ts` |
| ACE: playbook bullets with helpful/harmful counts; ground truth only (−3.4 to −3.7 pts without labels) | lessons as nodes, credited by realized outcomes, retracted when harmful ≥ helpful+2 | `learn/score.ts`, `memory/dream.ts` |
| GEPA: reflective mutation from a few cases; Pareto-front parent selection | agent evolution | `learn/evolve.ts`, `core/evolution.ts` |
| staged acceptance with paired bootstrap; sealed held-out split | ratchet: time-split held-out replays, `ratchetAccept` | `core/evolution.ts` |
| Karpathy LLM Wiki: raw/ immutable, wiki/ compiled, index.md, log.md, lint | seed folders + wiki compiler + `wiki.stale` lint reflex | `core/seed.ts`, `memory/wiki.ts` |
| sleep-time compute / autoDream consolidation when idle | `dream` task gated on an idle queue | `memory/dream.ts` |
| backtests leak with date-filtered search (71–81%) | replays use only the system's own timestamped archive + as-of memory | `learn/evolve.ts` |

## From the founder's vault (Laifea)

Principles distilled from the vault notes ("Agentic Graph Engineering (2026
Synthesis)", "Anthropic Graph Engineering Playbook", "The Graph-Grounded
Kernel", "Sombra Asynchronous Swarm Architecture", "AI Agent Learnings: The
Claude Code Leak", "agents that ship", "betting the whole stack on
spacetimedb", "measuring gemini's invisible cache", "Multi-Source Correlation",
"Test-Time Policy Optimization", "Reward Hacking and the Genie Problem"):

- **Everything in SpacetimeDB**; the database is the synaptic ledger; compute
  is a stateless nozzle; rate limits pause cognition instead of losing it.
- **Five planes**; keep work lineage (ledger) separate from domain truth
  (graph); every output traceable.
- **The ratchet** (autoresearch): fixed metric, keep or revert, log every trial.
- **Skeptical memory**: memory is a hint; verify before acting.
- **Harness over model**: the log, not the model, decides progress; break
  repeated-failure loops; bounded budgets.
- **Byte-stable prompt prefixes** make Gemini's implicit cache the unit
  economics; measure the hit rate.
- **Multi-source correlation**: independent confirmations compound
  (1 − Π(1 − cᵢ)); those that share a source, or are measured to be right
  together, count once, at the strongest.
- **Negative space is informative** (TTPO): reflection targets the confident
  failure, not the whole trajectory.
- **Genie problem**: optimizers game proxies — hence ground-truth-only fitness,
  sealed evaluators, and hard-coded money rules no agent can edit.

## System 1: Jev and Laya

Two "System One" decision models launched in September 2026: **Jev**
(TypeSafe AI; hosted API, typed `noul`/`choice`/`score` questions with
calibrated probabilities, ~70–500 ms, $0.042 per 1M input tokens) and **Laya**
(Convai; open Apache-2.0 ModernBERT decision heads, ~33–40 ms on a T4,
Jev-compatible wire protocol via `laya-serve`). MIDAS treats them as the
fast reflex layer and tunes their *questions* (not weights) from experience;
Laya ships over-confident, so every reflex gets its own Platt calibrator.
