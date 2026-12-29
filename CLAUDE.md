# MIDAS — rules for coding agents

MIDAS is a self-hosted, open-source prediction-market trading harness:
news → System-1 reflexes (Jev/Laya) → Gemini Flash swarm → Gemini Pro
supervisor → deterministic decision/evaluation plane → paper or live orders on
Polymarket, with graph memory, calibration, and self-evolution. Deployment
target: **Vercel** (static UI) + **Modal** (engine + GPU models) +
**SpacetimeDB Maincloud** (all state). Read `docs/ARCHITECTURE.md` first.

## Hard rules

1. **Everything lives in SpacetimeDB.** No Redis, Postgres, vector DB, queue
   service or local state files. The engine is stateless: any process can die
   and another resumes from the tables. Vectors are `t.array(t.f32())` columns,
   queues are the `agent_task` ledger, schedules are scheduled tables or the
   engine scheduler with time-bucketed dedupe keys.
2. **Reducers are deterministic.** No `Date.now()`, `Math.random()`, network or
   filesystem inside `spacetimedb/src`. Time is `ctx.timestamp`, randomness is
   `ctx.random`. Reducers return nothing — clients read via subscriptions.
3. **Money safety is code, not prompts.** Risk limits, circuit breakers, the
   live-trading triple gate (`MIDAS_LIVE_TRADING`, per-session admin approval,
   readiness gate) and hard caps live in `packages/core/src/risk.ts`,
   `apps/engine/src/trade/*`. Never let an LLM output bypass them. Never
   weaken a gate to make a test pass. A decision's refusals carry a code
   (`packages/core/src/reasons.ts`): `hard` → skip, `data` → blocked,
   `transient` → wait. A new gate needs a code and a class.
4. **Memory is a hint.** Anything read from memory or the cache is re-verified
   before acting: every order is sized against a book fetched from the venue
   moments before (`hub.freshBook`).
5. **Only ground truth teaches.** Fitness, calibration, lesson credit and
   reflex coaching update only from realized prices or resolutions — never
   from another model's opinion.
6. **Replays are point-in-time.** Evolution and coaching replays must pass
   `asOfMs` to graph retrieval so candidates cannot see the future.
7. **Read-modify-write happens inside a reducer.** The engine's cache can be
   stale and several workers run at once, so never compute a new balance or
   share count client-side and write it back. Fills go through `bookFill`,
   marks through `markToMarket`; everything that sizes against a session
   (signal decisions, arbitrage baskets) is serialized per session
   (`sessionLock` in `trade/account.ts`), which holds across processes: a
   mutex, then the `session_lease` row (TTL 15 s, renewed every 5 s). A BUY
   placed after the lease was lost is refused in `execute()`; exits never
   take the lease.
8. **A global halt is one-way for agents and chats.** MCP and Telegram can
   engage it; only an admin releases it (Command page, or `POST /api/halt`
   with `MIDAS_ADMIN_TOKEN`). With `MIDAS_CONTROL_TOKEN` unset every write on
   the control surface is off, Telegram commands included.
9. **Budgets come from the ledger.** LLM spend is read from `llm_usage` (all
   workers, UTC day), never from process memory; session spend is tagged in
   the route as `<route>#s<sessionId>`.
10. **Capital is budgeted per strategy.** `session.strategyCaps` caps each
    strategy's share of equity (`strategyRoom` in `packages/core`); signal
    trades and baskets are refused or shrunk at the cap. `[]` means no
    budget. New sessions get 20% reaction, 20% value, 10% arb, 10% carry —
    judgement, not measurement; sessions created before the wave have none.

## SpacetimeDB 2.x (TypeScript) — verified API, do not invent others

- Module: `table(OPTIONS, COLUMNS)`; `schema({ a, b })` with ONE object;
  `export const name = spacetimedb.reducer({ args }, (ctx, args) => …)` — the
  export name is the reducer name. Entry file re-exports the schema default.
- Auto-inc insert needs `id: 0n`; `insert` returns the row. `u64`/`i64` are
  `bigint`. Update = spread the existing row. Index accessor = column name.
- Client: `DbConnection.builder().withUri().withDatabaseName().withToken()`,
  `conn.reducers.fooBar({ ...object })` (object syntax, returns a Promise),
  React: `useTable(tables.x)` returns `[rows, ready]` (`ready` = the
  subscription has loaded). A reducer's promise resolves after its transaction
  is applied to the client cache.
- **Gotcha (SDK 2.10):** unique non-PK columns are typed as ranged indexes but
  the runtime exposes only `find`. Use `byUnique()` from
  `apps/engine/src/util/rows.ts`. Primary keys: `.find()` works.
- **Gotcha:** client-side index lookups are full scans — cache hot paths
  (see the price-bar cache in `apps/engine/src/market/hub.ts`).
- **Gotcha:** column names with a digit followed by letters become camel-cased
  oddly in bindings (`x2h` → `x2H`). Avoid digits in column names.
- After any schema change: `npm run stdb:publish:local` and
  `npm run stdb:generate`. Never edit `packages/stdb-bindings/src` by hand.
- **Breaking change = export, wipe, import.** `npm run record:export -- out/record.json`,
  publish with `--delete-data=always`, `npm run record:import -- out/record.json`,
  *then* start the engine. Verified on 2.10.1 (2026-12-21): new tables, a new
  last column with `.default(…)`, new reducer arguments and public ↔ private
  migrate in place; a new field in a struct used as a column, a column that
  is not last, or one without a default needs the wipe.
- `RiskConfig` and `IntelConfig` are frozen structs: a new session setting is
  a new last column on `session` with a default (as `strategyCaps` is).
- Inserting an explicit id into an auto-inc column does not advance the
  counter (a later insert fails with `UniqueAlreadyExists`).
- A browser page never subscribes to all of `price_bar`: fetch the minutes it
  needs (`barWindows`; one flat `or(a, b, ...rest)` of 100 conditions worked on
  2.10.1, 2026-12-29).
- An optional reducer field is still required by the generated types: wrap the
  literal in `input<T>({…})` (`apps/engine/src/util/inputs.ts`). A column added
  to a record table also goes into `ADDED_COLUMNS` in `record-import.ts`, or
  older record files stop importing.
- **Access (F2).** Every client-callable reducer starts with a `require…`
  check and is listed in `apps/engine/test/access.test.ts`. A new table is
  readable by anyone until `spacetimedb/src/access.ts` has a rule for it; give
  owner data an indexed `sessionId`. Row rules need an indexed equality join
  with `session_access` first — one-off SQL accepts rules that subscriptions
  refuse, so test with a subscription. An identity without a role is refused
  by every reducer and sees owner tables as **empty**: "no rows" can mean "no
  role", so tools that read the record call `ensureEngineRole`. Roles are
  granted by an admin (`grantOperator`); the publisher is the first admin.
- CI pins the CLI to the version in `spacetimedb/package.json` (2.10.1); a
  newer CLI generates different bindings.

## Gemini (verified 2026-09)

- Models: Flash `gemini-3.8-flash`, Flash-Lite `gemini-3.5-flash-lite`, Pro
  `gemini-3.1-pro-preview`, embeddings `gemini-embedding-2` (no `taskType`;
  one `{parts:[{text}]}` per text or they merge into one vector). All are
  env-configurable — never hard-code a model id elsewhere.
- Gemini 3: leave temperature unset (1.0); use `thinkingLevel`, never together
  with `thinkingBudget`. Search grounding + JSON output compose.
- **Byte-stable prefixes.** System prompts in `apps/engine/src/llm/prompts.ts`
  are constants — never interpolate dates, ids or session data into them.
  Shared context goes first in the user turn, agent-specific text last, so
  swarm members share one implicitly cached prefix (≥4,096 tokens to qualify on
  3.x). Watch the `[cache]` log line and the `llm_usage` table.
- **Outside text is untrusted.** Text from a source, or written by a model that
  read one, enters a prompt only through `untrusted()` (`<<<SOURCE …
  SOURCE>>>`), and that system prompt ends with `UNTRUSTED_INPUT`. Operator
  notes and theses stay unwrapped; the wording of a market is outside text too. A
  forecast that sets `injectionSuspected` is
  dropped; if at least half do, no signal is written.
- Search results (docs read 2026-12-29, not tried live): Gemini grounding
  returns a redirect link and the publisher's domain, no page address and no
  date; `webSearchQueries` undercounts what is billed ($14 per 1,000 after
  5,000 free a month). `signal.primarySource` needs the exact page, so it is
  never true yet; a contradiction needs only the site, because it can only
  refuse a trade.
- Gemini API terms (read 2026-12-29) forbid storing, analysing or learning from
  grounded results and collecting their links. Redirect links are not followed
  and no supervisor note is kept from a Google-grounded answer. The search
  experiment (`MIDAS_EVIDENCE_EXPERIMENT`, off) needs the owner's decision on
  these terms first.

## Vercel AI Gateway (verified 2026-09)

- One `AI_GATEWAY_API_KEY`, base `https://ai-gateway.vercel.sh`. Client:
  `apps/engine/src/llm/gateway.ts`; `MIDAS_GEMINI_VIA` picks direct vs gateway.
- Jev: `POST /typesafe/v1/systemone`, model `typesafe-ai/jev`, TypeSafe's own
  shapes (`noul`/`choice`/`score`), so the System-One client is reused as-is.
- Gemini: `POST /v1/chat/completions` with `google/<id>` and
  `response_format: json_schema`. Shared `reasoning.effort` maps low→low and
  everything else→high on Gemini 3, so the exact level also goes in
  `providerOptions.{google,vertex}.thinkingConfig.thinkingLevel`.
- Google Search grounding is AI SDK-only; over REST use a gateway server tool
  (`{type:'vercel:perplexity_search', config:{query,…}}`, snake_case config,
  `tool_choice:'required'`). Billed cost: `provider_metadata.gateway.cost`.
- Embeddings: `POST /v1/embeddings` with `dimensions` (mapped to Gemini's
  `outputDimensionality`). Model list: `GET /v1/models` (no auth).
- `/v1/chat/completions` returns no raw search results, only
  `provider_metadata.gateway.gatewayToolCalls` and the cost (docs, 2026-12-29).
- Second model family: one swarm seat on `openai/gpt-6.1-terra` ($1 / $5 per 1M
  tokens, listed 2026-12-29) when a gateway key is set; `MIDAS_ALT_MODELS=none`
  turns it off. Not yet called live from here.
- Jev models listed 2026-12-29: `typesafe-ai/jev` (text), `jev-1.13.0`,
  `1.14.0`, `1.16.0` (vision). News images are fetched only by `s1/image.ts`,
  which must stay limited to public addresses.

## Polymarket (verified 2026-09)

- CLOB **V2** since 2026-04-28 (pUSD collateral). Use
  `@polymarket/clob-client-v2` with a viem signer; the V1 client is dead.
- `/book`: bids ascending and asks descending — best is LAST. Normalize.
- WebSocket keepalive: send text `PING` every 10 s; first book arrives as an array.
- **A trade prints once, on the token the taker traded** (measured 2026-12-21:
  0 of 1,000 public trades on both; the NO token carries 40–52% of prints).
  Subscribe to YES **and** NO and restate NO prints in YES terms
  (`apps/engine/src/market/tape.ts`); a YES-only stream sees about half the tape.
- Taker fee = `shares × feeRate × p × (1 − p)` (per-market `feeSchedule.rate`);
  makers pay 0. Tiers since 2026-11-20 (docs, read 2026-12-21): 0.05 sports,
  finance, tech, elections and 5/15-minute BTC; 0.01 other crypto,
  non-election politics, economics, culture, weather, mentions; 0
  geopolitics. Some sports markets still showed 0.03 — always read the
  market's own rate. `fee_rate_bps` on trade records is deprecated and 0.
- Verified 2026-12-21: Gamma `/markets` answers 422 on deep offsets — page
  with `/markets/keyset` (`next_cursor` → `after_cursor`). Tags come only with
  `include_tag=true`; a `condition_ids` lookup returns open markets unless
  `closed=true` is also asked. `/v2/prices-history` takes an explicit window
  of at most 15 days (`interval=max` = whole life at 12-hour points); 1-minute
  grain is kept ≥7 days, 5-minute ≥60, 30-minute ≥90, and an expired grain
  returns an empty page. Data API v1 is retired: `/v2/trades` takes
  `condition=`, pages by `next_cursor`, returns taker rows only. Measured
  2026-12-21: answers are cached 300 s by URL — a repeated URL can return an
  old tape; vary `limit` (`scripts/strategy/e1-review/trades-url.mjs`).
- Live fills (read in docs and SDK 1.2.0 on 2026-12-21, **not tested with a
  live account**): book them only from venue trade records through
  `bookVenueFill`, keyed `<tradeId>:<orderId>` — one trade can cover several
  maker orders, `bucket_index` changes between statuses, CONFIRMED can arrive
  before MATCHED, and a market BUY is a USD amount. Never book from the order
  answer. The live wallet holds nothing but MIDAS positions; a session paused
  with `reconcile: …` needs a person to compare wallet and ledger.
- Verified 2026-12: CLOB `/prices-history` is gone (410). Use
  `data-api.polymarket.com/v2/prices-history?token_id=&start=&end=&bucket_seconds=`
  (cursor-paged; `parsePriceHistory`). Gamma `/markets` serves at most 100 rows
  a page whatever `limit` says.
- Verified 2026-12-29: `/book` `timestamp` (ms) is the last change to that book,
  not the time of the answer (320 tokens, 640 poll pairs: it changed exactly
  when `hash` did; p90 88 s old). Never refuse a book for it: `Book.tsMs` is
  when we read it, `Book.venueTsMs` when the venue changed it.
- Verified 2026-12-29: a market's `gameStartTime` is the game start; an event's
  `startTime` is not. `/events` with `limit` above 50 needs
  `Accept-Encoding: gzip`. `/v2/trades` ignores `start`/`end` when queried by
  `condition`. A closed market shows liquidity 0. Closed markets with an
  end-date window seven weeks back answered 500 (recent windows work).
  `/v2/prices-history` at 60 s runs under a minute behind and ends about a
  minute before `closedTime`.
- A 50% midpoint is often not a price: of 1,856 resolved markets priced 5–95% a
  week before their end, 25% sat at 49–51% and the largest group (49.5¢)
  resolved YES about 22% of the time (measured 2026-12-29). The live gate takes
  its benchmark only from a book no wider than `maxSpread`.
- Gamma returns a closed market by `condition_ids` only with `closed=true`;
  `umaResolutionStatuses` keeps the history, so a past dispute stays visible.
  Unpaced listing can answer 429 (we pace at 12 requests/s). 12-hour price history
  reaches markets opened from about January 2023 (2026-12-29).
- GTD (docs 2026-12-29, not tested live): pulled one minute before its stated
  expiration; refused when it ends less than 3 minutes ahead. `size_matched` is
  in shares. A cancel can answer 200 with the order under `not_canceled`.
- Liquidity rewards: order score `((v − s)/v)² · size` inside the market's band
  `v`, two-sided minimum with `c = 3` for mids in [0.10, 0.90], sampled each
  minute (`packages/core/src/rewards.ts`). Gamma's band is in cents. Maker
  rebates start at $200K of 30-day maker volume — do not count them.
- A 50/50 `outcomePrices` is a resolution only when `umaResolutionStatus` is
  `resolved`; otherwise the market is just closed.

## Other venues (verified live 2026-12-21; `npm run venues:check`)

- **Kalshi**: prices are `*_dollars` strings, quantities `*_fp` strings; the
  book has bids only on both sides, best LAST. Only `finalized` is ground
  truth (`result` appears at `determined`). Taker fee 0.07 × series
  `fee_multiplier` × p(1−p). `mutually_exclusive` never implies exhaustive.
- **Manifold**: binary markets are cpmm-1; `resolutionProbability` is present
  on every resolution, so only `MKT` may use it.
- Kalshi's order book has no timestamp; Manifold's `lastBetTime` is the last
  trade against the pool (2026-12-29).
- CLOB `POST /prices` and `POST /books` need no key (2026-12-29): `/prices`
  answered 500 entries and refused 1,000; BUY is the best bid, SELL the best ask,
  "0" an empty side. Ladder wording: a bare "hit X" does not say which way it
  nests; "hit (low) X" nests downwards.
- **Deribit** (2026-12-29): `public/get_book_summary_by_currency?currency=BTC&kind=option`
  returns the whole chain without a key; `mark_iv` is in percent and
  `underlying_price` is that expiry's forward. Its policy asks clients to avoid
  redundant calls; we make 2 an hour.
- Calendar sources (`intel/catalyst-sources.ts`): FOMC page (statement 2 p.m.
  New York time on the last day), New York Fed calendar (current month only) and
  the OMB release schedule, copied once a year (the engine warns 45 days before
  it runs out). Do not fetch bls.gov: it refuses bots without contact details.
- Behind a proxy Node's `fetch` needs `NODE_USE_ENV_PROXY=1` (Node ≥ 22.21).

## Forecasting method (research-backed; see docs/RESEARCH.md)

- Forecasters are **blind** to the market price; combine by formula
  (log-odds pooling, calibration, then blend with the market at weight ≈0.25).
  Never aggregate forecasts with an LLM.
- News impact is a **log-odds shift** (log likelihood ratio);
  `deltaFromShift(p0, shift)` converts it to a price move.
- Trade gates: edge > half-spread + fee + minEdge + 1.5× ensemble spread
  (a reaction trade pays the fee on entry *and* exit — count both);
  skip if ≥50% of the predicted move already happened; value trades only for
  prices in [0.15, 0.85], ≥72 h from resolution, never buy under 10¢.
- A reaction trade measures staleness from the earlier of event time and
  publication time, and "already priced" from both, whichever shows more: a time
  a model read can only add a refusal. It is refused when a linked scheduled event
  starts before its time stop (`catalyst_in_window`). Value trades hold through.
- **Confirmations have an origin** (`packages/core/src/confirm.ts`). Everything
  that read the headline (Pro, swarm, System-1) counts once, at the strongest;
  a signal trade needs ≥2 and at least 1 from outside it (analogs, momentum,
  an independent outlet, a primary source). Weights are learned from the price
  *at the decision*, never at the news, or momentum is right by definition; a
  measured weight applies from 50 markets with a Wilson lower bound > 0.5, and
  is that bound. One measured as no better than a coin keeps its hand-set weight
  (the rule of #38); the report shows it, a person decides. Two that are right together (phi > 0.5) count as one.
- A `wait` is decided again up to twice and a `blocked` once, under refs
  `…:w<n>`, through every gate; `approved` and `skip` are final. A recheck is
  refused as `superseded` once a newer signal exists for the market. Count one
  decision per signal and session: the last attempt.
- Pool weights, slope and the model's weight against the price are fitted from
  resolved questions (`pool-fit`, `learn/pooling.ts`), tested only at 100, 200,
  400… events; live code reads only `fitted_param` rows with `inUse`. A fitted
  weight can only lower `modelTrust`; use `marketTrust()`, not the raw value.
- **Nothing on the trade path calls a forecaster.** The `forecast` task stores
  bands; `noiseHalfWidth` reads them and ignores one older than
  `MIDAS_BAND_MAX_AGE_MIN` (30), saying so in the decision. The gate uses the
  random walk's band until the model beats it out of sample: ≥200 paired
  forecasts, 8 markets, 5 days, 95% interval of the pinball-loss difference
  wholly below zero (`packages/core/src/pathscore.ts`). Measured 2026-12-21:
  TimesFM 2.5 does **not beat the random walk** (242 markets, n = 6,776:
  pinball −1.1% [−3.5%, +1.8%], coverage 78% vs 88%). A pre-registered audit
  found it correctly configured and still without an edge (310 markets,
  n = 8,574: +1.2% [−2.0%, +5.8%]; `modal/eval/results/RESULTS.md`). A model
  band with zero width never reaches the gate (`hasWidth`).
  `MIDAS_BAND_HYBRID` (off) scores the model's width around the last price as
  the candidate instead; it still has to beat the walk in `path_band` to set
  the gate. That lead passed against the current walk but not against one
  refitted to 80% coverage (−3.3% [−11.5%, +1.8%]): the walk's band is too wide.
- **Do not narrow the walk's band by one scale.** The walk over-covers (88%
  for a nominal 80%), but a single scale fitted for 80% (0.44) failed its
  pre-registered test 2026-12-21: pinball −6.3% [−12.9%, −2.0%], coverage at
  120 min 76.3% under the 77% guard (4,396 moments, 80 events;
  `modal/eval/results/RESULTS-rw-calibration.md`). Prices unchanged after 30
  min in 80% of moments make coverage a near-empty fitting target there.
- **Always report coverage of prices that moved, too.** The walk is too wide
  overall and too narrow for prices that move (61% / 63% at 30 / 120 min).
  `walk-adaptive` learns a width per horizon in `scorePathBands`; the gate uses
  it only when `acceptBand` passes. Replayed 2026-12-29 (n = 33,512, 94
  events): coverage 79.8%, pinball −3.4% [−5.0%, −1.9%], but 45% of moved
  prices at 30 min against the walk's 70% — not accepted. Chronos-3 is an
  optional challenger that never sets the gate (screen: −5.5% [−15.4%, +0.3%],
  n = 1,166, null). Numbers: `docs/research/2026-12-29-bands.md`.
- **Due once, from 2027-01-13 04:30 UTC** (before 2027-02-27): `python
  modal/eval/rw_horizon.py evaluate`, the pre-registered per-horizon walk test
  (#97). Do not change `fit.json`; if it passes, wire it behind an off flag.
- **Agent fitness** is the mean log-score improvement over the market price at
  forecast time, in nats, one observation per market, shrunk by `n / (n + k)`
  (`packages/core/src/fitness.ts`). A child replaces its parent only with
  > 0.005 nats per market on ≥20 held-out markets at 95% confidence. On an
  unresolved market the truth is the price two hours later, so a negative
  score there is not evidence of no skill.
- Replays show memory and time left as of the news, and leave out anything
  without a date (operator notes).

## Structural arbitrage (baskets)

- A basket stakes money on two facts about an event: `mutuallyExclusive`
  (enough for a NO basket) and `exhaustive` (required for a YES basket). A
  venue adapter's `outcomeGroup` must leave an event out rather than guess; on
  Polymarket only neg-risk events qualify, and augmented or partly paused
  events are never exhaustive.
- Size for the day the structure is wrong: break-loss (whole cost for YES, $1
  per set for NO) stays inside the per-position limit.
- Baskets and signal strategies never share a market: positions are keyed by
  (market, outcome), so a shared leg lets one exit unbalance the other's hedge.
- Live sessions never execute baskets (alert only) until multi-leg fills with
  a verified unwind exist. Basket legs never count toward the readiness gate.
- A single venue's YES ask + NO ask is always ≥ 1 on a unified book — do not
  build that check; cross-venue pairs need human-verified market matching.

## Paper record and structural strategies

- The readiness gate counts **one observation per market**
  (`packages/core/src/readiness.ts`): the model must beat the market price
  sampled at forecast time, with a cluster-bootstrap interval that excludes
  zero, and paper PnL must stay positive with open positions marked. Position
  `mode` is stamped by the reducer; only paper reaction/value trades count.
- Every interval in the gate is the widest of resampling markets, events and UTC
  days (`eventDayBootstrap`); forecasts and closed trades each need ≥20 events
  and ≥5 days. Calibration is an equivalence test, not ECE (owner's decision,
  #30): the whole 90% interval of the bias within ±6 points and of the slope
  within 0.65–1.54, noise-corrected error ≤ 0.04 (`calibtest.ts`). Too little
  data fails. After changing a threshold rerun `scripts/gate/calibration-sim.ts`.
- **Live reflex BUYs are refused** (`reflex_unproven`, in `decide` and in
  `execute`) until paper reflex positions show ≥50 closed trades on ≥20 events
  and ≥5 days with that interval above zero (#49). No setting turns this off.
- Live orders rest on the book only when `restingBlock` (`trade/resting.ts`)
  returns nothing (#32): the owner's `MIDAS_LIVE_RESTING_ORDERS`, the readiness
  gate, ≥14 clean reconciliation days with ≥60 venue fills since the last
  mismatch in any session, and a shadow-book policy whose interval is above
  zero counting every policy tried. Asked in decide, in `execute()` and on every
  reconcile pass; missing data refuses. They go out post-only GTD. Exits stay
  taker orders and never ask; a SELL is never blocked by the entry gates.
- **Every variant tried is a row in `strategy_trial`**, written through
  `recordTrials` before anyone acts on it, `--dry` backtests included. Act only
  on `passedDeflated`: trial k of a family needs one-sided p ≤ 0.05/(k(k+1)). A
  new family name for a new variant resets the count; do not. Because every try
  raises the bar, evolution and the coach only try again on ≥20 held-out cases no
  earlier try has judged.
- Refused trades are scored too (`learn/decision-score.ts`): hypothetical, an
  estimate, never added to a result. **What those numbers may be used for (owner,
  #50, before any existed):** a gate may only be *reconsidered* when the trades
  it alone refused show a positive return net of fees with a 95% interval above
  zero over ≥100 markets (and ≥20 events), on data the gate did not help choose.
  A change then runs on paper only, as a separate session, until its own record
  meets the same bar. A gate whose refusals lose money is evidence for keeping
  it. No automated process ever edits a gate; after such a change enter the date
  in `GATE_CHANGED_MS`.
- A value position is sold (`invalidated`) when the newest forecasts, at least
  two in a row and 30 minutes apart, put blended fair value under the bid net of
  the fee by more than `minEdge`. `closePosition` takes a typed `ExitReason`;
  `trade_order.refPrice` is the price an order was decided against. Whether this
  exit helps is unmeasured.
- Paper resting orders fill from the trade tape with a queue position
  (`makerfill.ts`), never from a touch of the quote.
- Carry (`risk.strategy: 'carry'`, `intel/structural.ts`) is opt-in and
  paper-only: favourites at 95–99¢, no sports, no disputed markets, one
  position per **cluster** (markets sharing an event, a series or a telling
  tag word — `clusterKeys`; an unknown word links, which costs a trade and
  never stacks a loss), 1% of bankroll at most for the whole possible loss
  including the fee and a walk up the book. Held to resolution with two
  exits: the market is disputed, or the best **offer** for the side falls
  under `CARRY_FLOOR` (0.85) — never the midpoint of a thin book.
- **Carry needs a stored backtest run.** Its edge is the lower end of the
  category's 95% interval from `backtest_run` (`carryEdge`,
  `measuredCarryEdge`); zero or less means no buy. `MIDAS_CARRY_EDGE` (0.005)
  applies only while no run is stored. Measured 2026-12-21 (4,182 non-sports
  markets, 979 events): +0.33 points [−0.91, +1.20] — **no measured edge**, so
  with a stored run carry buys nothing.
- Never judge a backtest sample chosen by *final* volume without comparing
  floors: a collapsing favourite is traded heavily, so a high floor selects
  upsets (−1.46 points at a $10,000 floor, +0.33 at $500). With too few
  trades (or fewer than 12 entry months for equities) no interval is given,
  and a strategy whose interval includes zero stays shadow-only.
- A backtest priced at midpoints without a spread and volume-tier control
  can pass falsely (one pre-registered test did, 2026-12-21). Record the
  controls with the run, or say it has none; a midpoint pass earns a forward
  test at real quotes, never a trade.
- `carry.settled` learns from resolutions only, one observation per market;
  `undefined` from `carrySettledScore` is not "safe".
- The reward scanner writes income **estimates** to `opportunity`; they are
  never a result. A measured replay of naive reward quoting netted ≈ 0 after
  adverse fills, so no quoting strategy trades until a shadow book says otherwise.
- The shadow book (`intel/shadowbook.ts`, `packages/core/src/quoting.ts`)
  writes only `shadow_quote` and `shadow_quote_day` and never places an order.
  A policy id names a fixed rule: change a rule under a new id, or old and
  new results mix. It gives no rate or verdict below 250 market-days, 20
  events and 20 days. Net = rewards + fill PnL + last inventory mark; never
  add `markoutUsd`.
- **The long-dated YES premium is the one effect that replicated** (`PREMIUM_RULE`,
  `packages/core/src/premium.ts`): buying NO in standalone non-sports markets ≥45
  days from their end returned +7.48 points [+4.46, +10.42] net of the fee and 1¢
  on data never looked at before (998 markets, 743 events, 2026-12-29;
  pre-registered). It is not a strategy yet: at 1% a position the 15% drawdown
  switch ends 25.1% of simulated years (0.5% is the largest tested size that
  passes, 1.7%), entries of 2025 H2 were flat (+0.24 [−9.16, +8.27]), and how much
  NO can be bought is unknown. It is absent in neg-risk groups whose midpoints add
  up: never extend the rule to them. Shadow only (`intel/premium.ts`:
  `shadow_candidate` kind `premium`, `shadow_quote` policy `premium-no`; kill
  criteria in `premium-forward.ts`, first verdict after 60 days). Paper trading it
  is a separate owner decision. A changed number needs a new pre-registration.
- All shadow candidates are scored by `resolveShadowCandidates` from the venue's
  payout; no scanner scores its own.
- Shadow recorders judge themselves by rules fixed on 2026-12-29
  (`docs/strategy/2026-12-29-closers-preregistered.md`): `intel/carry-shadow.ts`,
  `intel/violations.ts`, `intel/options-implied.ts`. None trades. Each writes its
  verdict once to `strategy_trial` and stops; a changed rule needs a new trial id.
  Candidates live in `shadow_candidate` as they were found, because `opportunity`
  is replaced on every scan. A heuristic reflex answer is never a verdict
  (`isModelVerdict`).
- Reflex coaching and agent evolution accept a change only when it wins on
  held-out, ground-truth cases at 95% confidence. `news.relevance` and
  `news.urgency` are selection-biased and never calibrated or retuned from
  outcomes. Scoreboard rows in `evolution_trial` have decision `measured`;
  anything counting rewrites filters on `metric = 'Brier (replayed)'`.
- **Result or estimate.** Every report section (`apps/engine/src/report.ts`)
  and every card on the web `/record` page is labelled `result` or `estimate`
  with a one-line basis; the two are never summed. The web page recomputes
  the report in the browser (`apps/web/src/features/record/data.ts`) and a
  test compares the two — change them together. Sections whose rows come from a
  core function are called through `apps/web/src/features/record/sections.ts`,
  never repeated. Every section in `EXTRA_SECTIONS` needs a card there with the
  report's kind in `SECTION_KIND`, or an entry in `REPORT_ONLY`; the test fails
  otherwise.
- News lag is measured only on dated items that appear while watching, never
  on the backlog after a start. Feed requests carry no contact or repository
  address.

## Equities (shadow only)

- `apps/engine/src/equities`: supplier → customer links from SEC 10-K (and
  newer 10-Q) customer-concentration text, a rules-based IPO screen from the
  Nasdaq calendar, daily bars from a source chain (`fetchDailyBars`: Alpaca,
  then Yahoo only with `MIDAS_EQUITY_YAHOO`) that answers "unknown" rather
  than guess and refuses a series staler than `MIDAS_EQUITY_MAX_STALE_DAYS`.
  Pure math in `packages/core/src/equity.ts`.
- Signals are recorded in `equity_signal` and scored once against realized
  prices net of costs and a benchmark. `equity_order` holds the round trip,
  one row per order, written before anything is sent; refs
  (`<signalRef>:entry`, `:exit`, `:exit:2`…) double as the broker's client
  order id. `MIDAS_EQUITY_PAPER_ORDERS` on with Alpaca keys = the paper
  account; otherwise the same rules run as a simulation from daily bars
  (`mode = 'sim'`). `AlpacaClient` accepts only
  `https://paper-api.alpaca.markets`; there is no `allowLive` option and no
  live equity path — do not add one.
- One open position per name. Exit order: stop, reversed signal, horizon. An
  open position that can't be priced blocks new entries, never exits. A paper
  sell never exceeds what the account holds. Do not pick a winner between two
  workers by row timestamps: write, re-check the caps, stand down.
- No keyless daily-price source allows our use (checked 2026-12-29: Stooq,
  api.nasdaq.com, Yahoo, MarketWatch, Twelve Data, Cboe, Stocklake; Alpha Vantage
  and OHLC.io need a key). Alpaca's free plan serves `feed=sip` history when
  `end` is ≥15 minutes old. New listings are sized by `sizingRisk`, never by a
  plain standard deviation of a few days.
- Customer → ticker resolution, 2,591 held-out 2019 filings: 117 resolved, 0
  wrong companies (95% upper bound about 2.6%).
- No equity rule has a measured result yet: the backtests
  (`npm run backtest -- equity-supply | equity-ipo`) need Alpaca keys and
  have not run on real data. Costs (5 bp slippage, 1 bp fee per side) are
  assumptions.
- SEC requires a contact in the User-Agent: it comes from
  `MIDAS_SEC_USER_AGENT`, never from code.

## Workflow

- `npm test` (core, engine and web: 1,000+ tests) and `npm run typecheck` must
  pass. Reducers are also tested against a real server:
  `cd apps/engine && npx vitest run --config test/stdb/vitest.config.ts`
  (needs `spacetime` 2.10.x and `faketime`); `scripts/smoke.sh` runs the
  engine for 75 s on a throwaway database with no provider keys. Both run in
  the CI job `spacetimedb`, not in `npm test`.
- External facts are verified against the live service or current docs and
  written down with the date; evidence is reported as measured, with n and an
  interval, and a null result is reported as null.
- Keep `packages/core` pure (no I/O) and tested; put I/O in `apps/engine`.
- `npm run keys:check` says which providers are configured and makes one free
  read each; `docs/KEYS.md` says which key unlocks which unverified part.
- A new report section is one file in `apps/engine/src/report/`, registered in
  `extra.ts`; its rows come from a pure function in `packages/core` that the web
  page calls too.
- Match the surrounding style: small modules, a header comment saying why the
  module exists, comments only where the reason is not obvious.
