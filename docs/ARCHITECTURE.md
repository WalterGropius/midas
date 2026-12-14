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
    T[("28 tables<br/>sessions · markets · news · signals<br/>graph memory · task ledger · calibration")]
    R["52 reducers<br/>(auth, DAG cascade, housekeeping)"]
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
| control | `session`, `session_market`, `seed_file`, `global_flag`, `operator(_request)` | humans own money and risk; agents never write them |
| execution | `agent_task` (the ledger), `engine_heartbeat` | leases, retries, dependency cascade, pausable cognition |
| artifact | `signal`, `agent_forecast`, `path_forecast`, `decision`, `trade_order`, `position`, `equity_point` | every output traceable to news, agents, gates and a fill |
| graph | `mem_node`, `mem_edge` | bi-temporal, provenance on every edge, reversible merges, point-in-time reads |
| evaluation | `decision.verdict/reasons`, `calibration_sample`, `calibrator`, `reflex`, `agent` fitness, `evolution_trial` | only ground truth teaches; ratchet or revert |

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
`forecast`, `wiki`, `dream`, `evolve`, `coach`, `arb`.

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

1. Fresh YES/NO books from the venue.
2. Candidates: **reaction** (trade the predicted move; skip if ≥50% already
   happened; exit on target/stop/time/exit-reflex) and **value** (market-
   blended fair value at trust ≈0.25; mid in [0.15, 0.85]; ≥72 h to
   resolution; hurdle = minEdge + half-spread + fee + 1.5× ensemble spread;
   ≥70% of forecasters on the side; post-only maker orders).
3. Gates: global halt, session status, live triple-gate, opposite position,
   max open positions, circuit breakers, event-cluster cap, independent
   confirmations ≥2 (Pro, swarm agreement, analogs, System-1 direction, price
   momentum, path forecast).
4. Size: fractional Kelly × confirmation confidence, walked through the book,
   capped by per-market / gross / cash / 20%-of-depth limits.
5. Record the decision with every reason, then execute (paper simulates
   fills against the real book including taker fees; resting maker orders
   fill only when the market trades through).

Portfolio loop: mark to the bid, settle resolutions, exits, daily-loss pause,
drawdown kill switch, equity curve.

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
spacetimedb/src/            schema.ts (28 tables) · index.ts (52 reducers)
packages/core/src/          pure, tested math: prob, aggregate, calibration,
                            kelly, arb (baskets), risk, graph (PPR), reaction, reflex,
                            evolution (Pareto + ratchet), seed folders
packages/stdb-bindings/     generated client bindings (npm run stdb:generate)
apps/engine/src/
  index.ts                  boot, roles, loops
  stdb.ts · config.ts       connection, env
  s1/                       System-1 clients (Jev/Laya/Flash/heuristic), reflex engine
  llm/                      Gemini (direct or AI Gateway), alt family, prompts, usage meter
  feeds/rss.ts              verified feed registry, conditional GET
  venues/                   Polymarket (+WS, CLOB V2), Manifold, Kalshi
  market/hub.ts             watched markets, live prices, 1-min bars
  intel/                    ingest, triage, swarm, deliberate, forecast,
                            arb (basket scanner)
  trade/                    decide, strategies (registry), basket (arbitrage),
                            account, executor, portfolio, readiness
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
  fresh book, session lock, one position per event, ≤1% of bankroll each.
  Reward rows are estimates only; nothing quotes for rewards yet.
- **`equity-links` / `equity-scan` / `equity-score`** (`equities/`) read SEC
  10-K filings for supplier → customer links, turn a customer's move into a
  lagged signal on its supplier, screen recent IPOs by fixed rules, and score
  every recorded signal once against realized prices net of costs. Shadow
  only; optional orders go to a broker's paper account.
- **`npm run report`** prints the record per strategy: realized PnL net of
  fees, open positions at mark, why the live gate is or is not open, and the
  equity signals' realized score. It is the single place to answer "does any
  of this work yet".

Schema note: this adds tables (`opportunity`, `equity_link`, `equity_signal`)
and columns (`session.dayKey`, `position.mode`, market reward fields, order
plan fields), so an existing database must be republished with
`--delete-data=always`.
