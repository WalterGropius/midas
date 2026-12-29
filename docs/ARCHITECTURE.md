# MIDAS architecture

MIDAS turns news into calibrated, risk-sized prediction-market trades, and
learns from every outcome. This page is the map; `CLAUDE.md` holds the rules,
`docs/RESEARCH.md` the evidence behind each design choice.

## Deployment shape

```mermaid
flowchart LR
  subgraph Vercel["Vercel (static)"]
    UI["Next.js UI<br/>sessions · onboarding · intel · memory · ledger"]
  end
  subgraph STDB["SpacetimeDB Maincloud — all state"]
    T[("48 tables<br/>sessions · markets · news · signals<br/>graph memory · task ledger · calibration")]
    R["76 reducers<br/>(auth, DAG cascade, housekeeping)"]
  end
  subgraph Modal["Modal"]
    E["engine (Node, always-on)<br/>leader loops + ledger workers<br/>control API :8080"]
    W["extra ledger workers<br/>(optional, scale out)"]
    I["intel (GPU, scale-to-zero)<br/>TimesFM 2.5 · Laya /v1/systemone"]
  end
  subgraph Ext["External"]
    PM["Polymarket<br/>Gamma · CLOB V2 · WS"]
    RSS["RSS: Bloomberg, WSJ, Fed, …"]
    G["Gemini 3.8 Flash / 3.1 Pro"]
    J["Jev (TypeSafe · AI Gateway)"]
    TG["Telegram · Discord · Slack · webhooks"]
  end
  UI <-- "WebSocket subscriptions + reducer calls" --> STDB
  UI -- "search (CORS)" --> PM
  E <-- "subscribe all + reducers" --> STDB
  W <--> STDB
  E --> I
  E <--> PM
  E --> RSS
  E --> G
  E --> J
  E <--> TG
```

The browser talks to SpacetimeDB directly; there is no web server. The
engine is stateless: kill it and a new container resumes from the tables.

## Three timescales

| Timescale | Who | What it does | Where |
|---|---|---|---|
| **milliseconds** — System 1 | Jev / Laya (or Flash-Lite / heuristic fallback) | typed, calibrated reflexes fanned out over every (headline × market), (position × tick), (entity × entity) pair: relevance, direction, urgency, novelty, escalate?, exit?, same entity?, grounded?, wiki stale? | `apps/engine/src/s1/*`, `packages/core/src/reflex.ts` |
| **seconds** — System 2 | Gemini Flash swarm → Gemini Pro supervisor | blind forecasts (fair value + log-odds news impact + half-life), pooled by formula; Pro resolves disagreements with search, faces a critic, passes a groundedness reflex | `apps/engine/src/intel/{swarm,deliberate}.ts` |
| **minutes–hours** — learning | Gemini Pro coach + deterministic scorers | reaction scoring, calibration, lessons, agent evolution (GEPA-style ratchet), reflex coaching (rewrite the question, replay, keep only if better), memory consolidation, wiki compilation | `apps/engine/src/learn/*`, `apps/engine/src/memory/*` |

The coach tuning System 1 is the "skateboarder" loop: reflexes fire thousands
of times a day, every firing is logged with a replayable state snapshot, and a
slow System-2 pass rewrites the reflex from its misfires — accepted only when
a paired replay says it is better.

## The pipeline for one headline

```mermaid
sequenceDiagram
  participant RSS as RSS / API / Telegram
  participant L as leader (ingest)
  participant DB as SpacetimeDB ledger
  participant T as triage worker
  participant S1 as System 1 (Jev/Laya)
  participant SW as swarm worker (Flash ×K)
  participant P as deliberate worker (Pro)
  participant D as decide worker
  participant V as venue (Polymarket)
  RSS->>L: items
  L->>DB: insert_news + enqueue triage (priority = regex urgency)
  DB-->>T: claim (lease)
  T->>S1: relevance/direction/urgency × every watched market (parallel)
  T->>DB: graph: event, entities, edges · news triage
  opt reflexes confident + urgent
    T->>DB: reflex signal + decide task (small stake, fast)
  end
  T->>DB: swarm task per relevant market
  DB-->>SW: claim
  SW->>SW: K blind forecasters, shared cached prefix
  SW->>DB: signal (pooled, calibrated) + agent forecasts
  alt disagreement / edge / near resolution
    SW->>DB: deliberate task
    DB-->>P: claim
    P->>P: critic → Pro + search → groundedness reflex
    P->>DB: pro signal + decide tasks
  else
    SW->>DB: decide task per session
  end
  DB-->>D: claim
  D->>V: fresh books (memory is a hint)
  D->>D: strategies, gates, confirmations, Kelly, risk
  D->>DB: decision (approved/rejected + reasons)
  D->>V: order (paper simulation or live)
```

## Planes (graph-engineering reference architecture)

| Plane | Tables | Rule |
|---|---|---|
| control | `session`, `session_market`, `seed_file`, `global_flag`, `operator`, `operator_invite`, `session_access`, `session_lease` | humans own money and risk; agents never write them |
| execution | `agent_task` (the ledger), `engine_heartbeat` | leases, retries, dependency cascade, pausable cognition |
| artifact | `signal`, `agent_forecast`, `path_forecast`, `decision`, `trade_order`, `position`, `equity_point`, `catalyst` | every output traceable to news, agents, gates and a fill |
| graph | `mem_node`, `mem_edge` | bi-temporal, provenance on every edge, reversible merges, point-in-time reads |
| evaluation | `decision.verdict/reasons`, `calibration_sample`, `calibrator`, `reflex`, `agent` fitness, `evolution_trial`, `path_band`, `band_scale`, `backtest_run`, `feed_health`, `shadow_quote(_day)`, `shadow_candidate`, `decision_score`, `confirm_weight`, `fitted_param`, `strategy_trial`, `reconcile_day` | only ground truth teaches; ratchet or revert |

"Every important output can be traced to an objective, a plan, an artifact, a
source, a graph path, an evaluator decision, and a bounded execution record."

## The ledger (execution plane)

`agent_task` rows are the unit of work: `kind`, `payload` (JSON), `status`
(`blocked → pending → running → done | failed | cancelled`), `deps`, lease
owner/expiry, attempts, model, tokens, cached tokens, cost. Reducers do the
bookkeeping transactionally:

- `enqueue_tasks` — idempotent by `dedupe_key`; tasks with unfinished
  dependencies start `blocked`.
- `claim_tasks` — a worker leases up to *n* runnable tasks (priority, then age).
- `complete_task` — marks done, **unblocks dependents** ("falling dominoes"),
  enqueues follow-ups atomically.
- `fail_task` — retry with backoff or fail and cancel dependents.
- scheduled `housekeeping` — reaps expired leases every 30 s, prunes history.

Any number of engine processes can pull from the ledger. That is the
parallelism knob: pool sizes per kind (`MIDAS_WORKERS_*`) and extra worker
containers on Modal (`MIDAS_ROLE=worker`).

Task kinds: `triage`, `swarm`, `deliberate`, `decide`, `reflect`, `calibrate`,
`forecast`, `wiki`, `dream`, `evolve`, `coach`, `arb`, `structural`, `catalysts`
(scheduled events, 6 h), `decision-score` (30 min), `confirm-weights` (6 h),
`pool-fit` (12 h), `evidence-trial` (daily), `digest`, the equity tasks and the
shadow recorders below.

## Memory

- **Graph** (`mem_node`/`mem_edge`): entities, events (news), markets,
  lessons. Edges: `mentions`, `about`, `related`, `moved` (realized Δ after a
  headline — the empirical prior), `lesson_for`, `learned_from`,
  `merged_into`. Retrieval = HippoRAG-style Personalized PageRank (damping 0.5,
  ≤5 seeds weighted by specificity) + embedding cosine + recency + salience,
  with `asOfMs` for replays.
- **Analog prior**: realized reactions of similar past headlines, kernel-
  weighted by embedding similarity and age, blended into the swarm's expected
  move when the effective sample size is ≥2. This is compounding experience in
  numbers, not prose.
- **Lessons**: written by the reflection task after big misses; credited
  helpful/harmful only by later outcomes (ACE); retracted when harmful ≥
  helpful + 2; injected into prompts on demand via retrieval.
- **LLM wiki** (per session, in `seed_file`): `raw/` immutable, `wiki/`
  compiled by agents (market pages, lessons, index, log), `SCHEMA.md`
  conventions. A `wiki.stale` reflex lints pages in parallel; only stale pages
  are recompiled.
- **autoDream**: when the queue is idle, entity resolution (lexical candidates
  → `entity.same` reflex at p ≥ 0.9 → reversible merge), draft promotion,
  lesson retraction.

## Decisions (deterministic)

`apps/engine/src/trade/decide.ts`, per (signal × session):

1. Fresh YES/NO books from the venue, refused as `stale_book` when read more
   than 5 s ago. News is dated by the event it reports when the text says so.
2. Candidates: **reaction** (trade the predicted move; skip if ≥50% already
   happened; exit on target/stop/time/exit-reflex) and **value** (market-
   blended fair value at trust ≈0.25; mid in [0.15, 0.85]; ≥72 h to
   resolution; hurdle = minEdge + half-spread + fee + 1.5× ensemble spread;
   ≥70% of forecasters on the side; post-only maker orders).
3. Gates: global halt, session status, live triple-gate, opposite position,
   max open positions, circuit breakers, event-cluster cap, a scheduled event
   inside a reaction trade's window, and confirmations: ≥2, at least one from
   outside the headline (analogs, price momentum, an independent outlet, a
   primary source). Pro, swarm and System-1 all read the headline and count once.
4. Size: fractional Kelly × confirmation confidence, walked through the book,
   capped by per-market / gross / cash / 20%-of-depth limits.
5. Record the decision: every reason with its code, the status, the plan and
   what was known (book, ages, who confirmed). Then execute (paper simulates
   fills against the real book including taker fees; resting maker orders
   fill only when the market trades through).

A status is `approved`, `skip` (a hard rule), `blocked` (data missing: alerted,
tried once more after a minute) or `wait` (a condition that can pass: tried up to
twice more). A recheck is a new `decide` task that runs all five steps again.
Every decision is scored later against what the market did (`decision_score`),
so the report can say what each gate saved or cost; nothing acts on that number.

Portfolio loop: mark to the bid, settle resolutions, exits (target, stop, time,
exit reflex, and a value position whose newer forecasts argue against it),
daily-loss pause, drawdown kill switch, equity curve.

What wave 1 added to this plane:

- **Session lock across processes.** `sessionLock` is a mutex, then the
  `session_lease` row (TTL 15 s, renewed every 5 s, wait at most 30 s, then
  the task retries). A BUY placed after the lease was lost is refused in
  `execute()`; exits do not take the lease.
- **Strategy budgets.** `session.strategyCaps` caps each strategy's share of
  equity; `strategyRoom` refuses or shrinks a signal trade, a basket or a
  carry buy at the cap. Defaults for new sessions: 20% reaction, 20% value,
  10% arb, 10% carry (judgement, not measured). There is no UI to edit caps
  yet, and older sessions have none.
- **Noise band from storage.** The `forecast` task stores path forecasts and
  two scored samples per market and horizon in `path_band` (the model's and
  `logit-random-walk`'s). `noiseHalfWidth` reads the stored band, never calls
  a forecaster, ignores one older than `MIDAS_BAND_MAX_AGE_MIN`, and uses the
  random walk's band until the model beats it out of sample
  (`core/pathscore.ts`). `path_forecast.model` reads "…, band
  logit-random-walk" when the line is the model's and the band is not. A third
  band, `walk-adaptive`, learns its width per horizon inside `scorePathBands`
  (`band_scale`) and is held to a stricter rule (`acceptBand`).
- **The tape has both tokens.** A trade prints on the token the taker traded,
  so the hub subscribes to YES and NO and restates NO prints in YES terms
  (`market/tape.ts`). Paper resting orders fill from that tape with a queue
  position; a paper resting SELL still fills only on a cross.
- **Live fills** (`trade/reconcile.ts`, every `MIDAS_LIVE_RECONCILE_SEC`) are
  booked only from venue trade records through `bookVenueFill`, keyed
  `<tradeId>:<orderId>`; a disagreement between wallet and ledger pauses the
  session with `reconcile: …`. Built against a faked venue; not yet run with
  a real account. Every comparison is counted per day in `reconcile_day`.
- **Live resting orders** (`trade/resting.ts`) are built and shut: they need the
  owner's flag and three conditions read from the ledger at order time and on
  every reconcile pass. An order that loses its permission, its session, its
  market or its 6 hours is pulled; a global halt pulls all of them at once.
- **Live reflex trades** wait for their own paper record (`trade/reflex-gate.ts`).
- **Halt.** Engaging the global halt is open to the UI, HTTP, Telegram and
  MCP; releasing it needs an admin (UI, or `MIDAS_ADMIN_TOKEN`).
- **Budgets.** LLM spend is read from `llm_usage` across workers per UTC day.
  Worst-case overshoot: the calls already admitted when the limit is reached.

## Learning (what counts as better)

- **Agent fitness** = mean log-score improvement over the market price at
  forecast time, in nats per market, one observation per market; truth is the
  resolution, or the realized price two hours after the news until the market
  resolves; shrunk toward the population mean by `n / (n + k)`, `k` ≥ 100
  markets (`core/fitness.ts`). It replaced `20 × reaction error + 2 × Brier`
  per forecast, which never looked at the market price. A child replaces its
  parent only with > 0.005 nats per market on ≥ 20 held-out markets at 95%
  confidence. Evolution trials carry the metric `log loss vs market` (lower
  is better, below zero beats the market). Agent rows in the UI still show
  reaction error and Brier; those describe an agent but no longer drive its
  weight. Caveat: on an unresolved market a forecaster who is right against
  an unmoved price scores negative; separating the two needs a `resolved`
  column on the stored case.
- **Trials are counted** (`core/trials.ts`, `learn/trials.ts`): agent rewrites,
  reflex rewrites, backtests and fits each belong to a family in
  `strategy_trial`, and the bar rises with every try, so an endless search has a
  5% chance in total of promoting something without an edge.
- **Fitted weights** (`learn/pooling.ts`): weights of the model families, the
  extremizing slope and the model's weight against the price per liquidity and
  time bucket, from resolved questions only; used once they win on later ones.
- **Reflex coach**: a rewrite is kept only when it wins on held-out
  ground-truth cases; the scoreboard is `evolution_trial` rows with decision
  `measured`. `news.relevance` and `news.urgency` are never retuned from
  outcomes. `carry.settled` learns from resolutions only.

The playbooks that read a signal are a registry (`trade/strategies.ts`): each
is a pure function from (signal, fresh quote, limits) to a candidate with its
blockers, so a new strategy is one entry and inherits every gate above. A
session's `strategy` setting picks which run: `reaction`, `value`, `arb`, or
`both` (all of them).

## Structural arbitrage (no forecast)

The best-evidenced edge needs no model. In an event whose outcomes are
mutually exclusive, one NO share of each of *k* outcomes pays at least *k − 1*;
if they are also exhaustive, one YES share of each pays exactly 1. When the
asks plus taker fees sum to less than that, the basket is bought whole.

1. **Find** (`intel/arb.ts`, every `MIDAS_ARB_EVERY_MIN`): watched events plus
   the busiest multi-outcome events of every venue that implements
   `Venue.outcomeGroup` — the adapter vouches for `mutuallyExclusive` and
   `exhaustive`, and leaves a group out rather than guess. On Polymarket only
   neg-risk events qualify; augmented events and events with a paused outcome
   are exclusive but not exhaustive, so they only ever get NO baskets. Quotes
   screen an event for free; only candidates have their books fetched.
2. **Plan** (`core/arb.ts` `planBasket`): walk every leg's book at once and buy
   sets while the marginal set still clears a profit floor plus the time value
   of the capital locked until resolution (`MIDAS_ARB_HURDLE_APR`).
3. **Gate and size** (`trade/basket.ts`, under the same per-session lock as
   `decide`): halt, session status, circuit breakers, cash, gross exposure (a
   configurable share of it), and a cap on what the basket would lose *if its
   structure proved false* — the whole cost for a YES basket, $1 a set for a
   NO basket — held inside the per-position limit.
4. **Execute**: paper sessions fill every leg against books fetched moments
   before, in equal size; the decision records what a guaranteed dollar cost.
   Live sessions are refused and alerted — a multi-leg fill on a real book
   can stop half-way and the unwind is not built.

Baskets are isolated from the signal strategies (positions are keyed by
market and outcome): a basket never opens on a market the session already
trades, `decide` never trades a basket leg, a basket counts as one open
position, and its legs stay out of the readiness gate's trade sample.

## Code map

```
spacetimedb/src/            schema.ts (48 tables) · index.ts (76 reducers) · access.ts (who may read what)
packages/core/src/          pure, tested math: prob, aggregate, calibration,
                            kelly, arb (baskets), risk, graph (PPR), reaction, reflex,
                            evolution (Pareto + ratchet), seed folders
packages/stdb-bindings/     generated client bindings (npm run stdb:generate)
apps/engine/src/
  index.ts                  boot, roles, loops
  stdb.ts · config.ts       connection, env
  s1/                       System-1 clients (Jev/Laya/Flash/heuristic), reflex engine
  llm/                      Gemini (direct or AI Gateway), alt family, prompts, usage meter
  feeds/                    feed registry, conditional GET, health (feed_health), lag
  backtest/                 npm run backtest: carry, reaction, value, equity-supply, equity-ipo
  equities/                 EDGAR links, price chain, IPO screen, paper/sim orders, backtest
  report.ts                 the results report (CLI, GET /api/report, daily digest)
  record-export/import.ts   save and restore the paper record
  access-check.ts           connects as a stranger and fails on any leak
  venues/                   Polymarket (+WS, CLOB V2), Manifold, Kalshi
  market/hub.ts · tape.ts   watched markets, live prices, 1-min bars, YES+NO trade tape
  intel/                    ingest, triage, swarm, deliberate, forecast,
                            arb (basket scanner), structural, shadowbook
  trade/                    decide, strategies (registry), basket (arbitrage),
                            account (session lock + lease), executor, portfolio,
                            readiness, reconcile (live fills), makerfill
  learn/                    score, calibrate, reflect, evolve (+ reflex coach)
  memory/                   graph, wiki, dream
  ledger/                   worker, scheduler, task helpers
  connectors/               HTTP control API, Telegram, alerts
  mcp.ts                    MCP server over the control API
apps/web/                   static Next.js UI
modal/                      intel service (TimesFM + Laya), engine host
seeds/                      example seed folder
```

## Beyond news: structural scanners, equities, and the results report

Three things run beside the news pipeline, all as ordinary `agent_task` work:

- **`structural`** (`intel/structural.ts`, every 30 min) pages the busiest
  2,000 Polymarket markets and writes two kinds of `opportunity` row: an
  estimate of liquidity-reward income for a modelled two-sided quote, and
  carry candidates (95–99¢ favourites near resolution). Paper sessions whose
  strategy is `carry` buy the best candidates through the normal trade plane —
  fresh book, session lock, one position per cluster (event, series or
  telling tag), ≤1% of bankroll for the whole possible loss, inside the carry
  strategy cap. The edge is the lower end of the measured interval in the
  stored `backtest_run` (zero or less = no buy), so with today's measurement
  carry buys nothing; without a stored run it falls back to
  `MIDAS_CARRY_EDGE`. A held position is sold when its market is disputed or
  the best offer falls under 0.85. Reward rows are estimates only; nothing
  quotes for rewards. The **shadow book** (`intel/shadowbook.ts`, a loop on
  the leader, not a ledger task) tests it: every minute it holds hypothetical
  two-sided quotes on the scanner's best `MIDAS_SHADOW_MARKETS` under four
  fixed policies, fills them from its own YES+NO trade tape and from offers
  that arrive at or through the quote, takes markouts at 1, 5 and 30 minutes,
  and writes only `shadow_quote` and `shadow_quote_day`. It places no order.
  Net = rewards + fill PnL + the last inventory mark at the bid after the
  exit fee; no rate or verdict is given below 250 market-days, 20 events and
  20 days (about a month at the default).
- **The long-dated premium** (`intel/premium.ts`): `premium-scan` (every 30 min)
  writes down what NO really costs in each new market that meets the rule,
  `premium-bids` (hourly) follows one hypothetical resting NO bid per market
  through the trade history, and `shadow-score` (hourly) values every kind of
  shadow candidate at the venue's payout. No orders.
- **Shadow recorders** ask one question each, never trade, and stop once they have
  an answer. `structural` also writes every carry favourite with the settlement
  reflex's verdict (#88). `violations` scans every 5 minutes for 7 days for sets
  and ladders of markets that contradict each other: the full event list every 2
  hours (about 45 MB compressed), otherwise 100–200 small price requests a scan.
  `options-implied` compares BTC and ETH threshold markets with Deribit's option
  smile every hour (about 3,500 `path_band` rows a day).
- **`equity-links` / `equity-scan` / `equity-score`** (`equities/`) read SEC
  10-K filings for supplier → customer links, turn a customer's move into a
  lagged signal on its supplier, screen recent IPOs by fixed rules, and score
  every recorded signal once against realized prices net of costs. Shadow
  only. **`equity-orders`** (hourly: settle, exits, entries) runs the round
  trip in `equity_order` — on Alpaca's paper account, or as a simulation from
  daily bars — and keeps running while a position is open even if the plane
  is switched off.
- **`digest`** (once per UTC day from `MIDAS_DIGEST_UTC_HOUR`) sends the
  report to the alert channels.
- **`npm run report`** (`-- --json`; `GET /api/report` with the control
  token) gives the record per strategy: realized PnL net of fees, open
  positions at mark, why the live gate is or is not open, band coverage per
  model, reaction results by news age, the equity signals' realized score.
  Every section is labelled `result` or `estimate` with its basis. The web
  page `/record` (tabs: Readiness & strategies, Decisions & gates, Execution,
  Forecasts, Opportunities, Equities, Backtests & feeds) computes the same
  numbers in the browser from subscriptions, and a test holds the two together;
  sections without a card yet are in the text report only. It is the single place to answer "does any of this work yet".

Schema note: wave 1 adds tables (`session_lease`, `shadow_quote`,
`shadow_quote_day`, `backtest_run`, `path_band`, `equity_order`,
`feed_health`, `venue_fill`, `session_access`, `operator_invite`), the column
`session.strategyCaps`, and removes `operator_request`. It migrates in place
from the previous schema; for a change that does not, export the record,
publish with `--delete-data=always`, import, then start the engine
(`docs/DEPLOY.md`).
