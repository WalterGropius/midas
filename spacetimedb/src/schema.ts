// MIDAS — SpacetimeDB schema.
//
// One rule: everything lives here. The engine is a stateless compute nozzle;
// any engine process can die and a new one resumes from these tables.
//
// Planes (graph-engineering reference architecture):
//   control    → session, session_lease, session_market, seed_file, global_flag, operator
//   access     → session_access, operator_invite (who may read what: access.ts)
//   execution  → agent_task (the synaptic ledger / task DAG), engine_heartbeat, feed_health
//   artifact   → signal, agent_forecast, path_forecast, decision, trade_order, venue_fill, catalyst
//   graph      → mem_node, mem_edge (canonical vs draft, bi-temporal edges)
//   evaluation → decision.verdict/reasons, evolution_trial, agent fitness,
//                backtest_run, path_band, band_scale, shadow_quote, shadow_quote_day,
//                shadow_candidate, decision_score, confirm_weight, fitted_param,
//                strategy_trial, reconcile_day
//
// Changing it without losing the paper record (measured on 2.10.1, 2026-12-21):
// a new table, a new column at the END of a table with `.default(…)`, new
// reducer arguments and public ↔ private all migrate in place. A new field in
// a struct used as a column (RiskConfig, IntelConfig), a column anywhere but
// the end, or one without a default does not: it needs `--delete-data`, and
// then `npm run record:export` before and `npm run record:import` after.
import { schema, table, t } from 'spacetimedb/server';

// ───────────────────────────── shared object types ─────────────────────────────

// Stored inside session.risk, so its shape is frozen: a new field here cannot
// be migrated in place. New risk settings become session columns instead, as
// strategyCaps did.
export const RiskConfig = t.object('RiskConfig', {
  // fraction of full Kelly actually bet (0.25 = quarter Kelly)
  kellyFraction: t.f64(),
  // max % of equity in one market
  maxPositionPct: t.f64(),
  // max % of equity deployed across all markets
  maxGrossExposurePct: t.f64(),
  // pause the session when the day's loss exceeds this % of day-start equity
  maxDailyLossPct: t.f64(),
  // kill the session when drawdown from peak exceeds this %
  maxDrawdownPct: t.f64(),
  // minimum edge (prob points, after costs) to open a position
  minEdge: t.f64(),
  // do not trade books wider than this (prob points)
  maxSpread: t.f64(),
  // λ in logit space: weight on the model vs the market price (0 = pure market)
  modelTrust: t.f64(),
  maxOpenPositions: t.u32(),
  // 'reaction' (news shocks) | 'value' (fair value to resolution) | 'both'
  strategy: t.string(),
});

// The most of the bankroll one strategy may have at work.
export const StrategyCap = t.object('StrategyCap', {
  strategy: t.string(), // 'reaction' | 'value' | 'arb' | 'carry'
  maxPct: t.f64(), // fraction of bankroll, 0..1
});

export const IntelConfig = t.object('IntelConfig', {
  // number of Flash forecasters in the swarm per (news, market) pair
  swarmSize: t.u32(),
  // hard cap on Pro deliberations per hour for this session
  proCallsPerHour: t.u32(),
  // escalate to Pro when |edge| exceeds this
  escalateEdge: t.f64(),
  // … or when swarm disagreement (std of log-odds) exceeds this
  escalateDisagreement: t.f64(),
  dailyLlmBudgetUsd: t.f64(),
});

export const SeedFileInput = t.object('SeedFileInput', {
  path: t.string(),
  kind: t.string(), // 'config' | 'schema' | 'raw' | 'wiki'
  content: t.string(),
});

export const SessionMarketInput = t.object('SessionMarketInput', {
  conditionId: t.string(),
  note: t.string(),
  prior: t.option(t.f64()),
});

export const MarketInput = t.object('MarketInput', {
  conditionId: t.string(),
  marketId: t.string(),
  question: t.string(),
  slug: t.string(),
  description: t.string(),
  category: t.string(),
  endDate: t.string(),
  yesTokenId: t.string(),
  noTokenId: t.string(),
  tickSize: t.f64(),
  minOrderSize: t.f64(),
  negRisk: t.bool(),
  eventId: t.string(),
  negRiskMarketId: t.string(),
  outcomeLabel: t.string(),
  feeRate: t.f64(),
  active: t.bool(),
  closed: t.bool(),
  bestBid: t.f64(),
  bestAsk: t.f64(),
  lastPrice: t.f64(),
  volumeDay: t.f64(),
  liquidity: t.f64(),
  rewardsMinSize: t.f64(),
  rewardsMaxSpread: t.f64(),
  rewardsDailyRate: t.f64(),
});

export const PriceBarInput = t.object('PriceBarInput', {
  conditionId: t.string(),
  ts: t.timestamp(),
  open: t.f64(),
  high: t.f64(),
  low: t.f64(),
  close: t.f64(),
  bid: t.f64(),
  ask: t.f64(),
});

export const NewsInput = t.object('NewsInput', {
  hash: t.string(),
  source: t.string(),
  feed: t.string(),
  title: t.string(),
  summary: t.string(),
  url: t.string(),
  publishedAt: t.timestamp(),
  urgency: t.f64(),
  // picture attached to the item, '' or absent = none
  imageUrl: t.option(t.string()),
});

export const NewsTriageInput = t.object('NewsTriageInput', {
  newsId: t.u64(),
  status: t.string(),
  urgency: t.f64(),
  sentiment: t.f64(),
  novelty: t.f64(),
  eventType: t.string(),
  entities: t.array(t.string()),
  marketIds: t.array(t.string()),
  triageNote: t.string(),
  // when the reported thing happened (ms since the epoch); absent keeps what is stored
  eventMs: t.option(t.f64()),
});

export const SignalInput = t.object('SignalInput', {
  ref: t.string(),
  newsId: t.u64(),
  conditionId: t.string(),
  layer: t.string(),
  expectedDelta: t.f64(),
  deltaQ10: t.f64(),
  deltaQ90: t.f64(),
  halfLifeMin: t.f64(),
  probYes: t.f64(),
  probMarket: t.f64(),
  confidence: t.f64(),
  disagreement: t.f64(),
  nAgents: t.u32(),
  rationale: t.string(),
  analogCount: t.u32(),
  analogMeanDelta: t.f64(),
  // absent = not checked: false / 0 / '' / 0
  primarySource: t.option(t.bool()),
  sourceCount: t.option(t.u32()),
  evidenceSource: t.option(t.string()),
  costUsd: t.option(t.f64()),
});

export const AgentForecastInput = t.object('AgentForecastInput', {
  agentId: t.u64(),
  probYes: t.f64(),
  expectedDelta: t.f64(),
  halfLifeMin: t.f64(),
  confidence: t.f64(),
  rationale: t.string(),
  latencyMs: t.u32(),
  // model id that answered; absent = not recorded
  model: t.option(t.string()),
});

export const SignalScoreInput = t.object('SignalScoreInput', {
  signalId: t.u64(),
  realizedShort: t.option(t.f64()),
  realizedMid: t.option(t.f64()),
  realizedLong: t.option(t.f64()),
  absError: t.option(t.f64()),
  final: t.bool(),
});

export const AgentForecastScoreInput = t.object('AgentForecastScoreInput', {
  forecastId: t.u64(),
  brier: t.option(t.f64()),
  reactionErr: t.option(t.f64()),
});

export const PathForecastInput = t.object('PathForecastInput', {
  conditionId: t.string(),
  baseTs: t.timestamp(),
  stepSec: t.u32(),
  lastPrice: t.f64(),
  point: t.array(t.f64()),
  q10: t.array(t.f64()),
  q90: t.array(t.f64()),
  model: t.string(),
  newsAdjusted: t.bool(),
});

export const DecisionInput = t.object('DecisionInput', {
  ref: t.string(),
  sessionId: t.u64(),
  conditionId: t.string(),
  signalRef: t.string(),
  action: t.string(),
  strategy: t.string(),
  fairProb: t.f64(),
  marketPrice: t.f64(),
  edge: t.f64(),
  kellyFraction: t.f64(),
  sizeUsd: t.f64(),
  confirmations: t.u32(),
  confidence: t.f64(),
  verdict: t.string(),
  reasons: t.array(t.string()),
  // absent = not recorded; see the columns of `decision`
  status: t.option(t.string()),
  codes: t.option(t.array(t.string())),
  bestBid: t.option(t.f64()),
  bestAsk: t.option(t.f64()),
  bookAgeMs: t.option(t.f64()),
  newsAgeMin: t.option(t.f64()),
  attempt: t.option(t.u32()),
  confirmedBy: t.option(t.array(t.string())),
  origin: t.option(t.string()),
  targetPrice: t.option(t.f64()),
  stopPrice: t.option(t.f64()),
  timeStopMicros: t.option(t.i64()),
});

export const OrderInput = t.object('OrderInput', {
  ref: t.string(),
  sessionId: t.u64(),
  decisionRef: t.string(),
  conditionId: t.string(),
  tokenId: t.string(),
  outcome: t.string(),
  side: t.string(),
  price: t.f64(),
  size: t.f64(),
  status: t.string(),
  mode: t.string(),
  externalId: t.string(),
  filledSize: t.f64(),
  avgFillPrice: t.f64(),
  feeUsd: t.f64(),
  note: t.string(),
  // exit plan a resting order hands to the position it opens ('' = none)
  strategy: t.string(),
  targetPrice: t.f64(),
  stopPrice: t.f64(),
  timeStopMicros: t.i64(),
  // paper only: shares resting ahead of this order at its price
  queueAhead: t.f64(),
  // absent keeps what an existing row has
  refPrice: t.option(t.f64()),
  exitReason: t.option(t.string()),
  origin: t.option(t.string()),
});

// One fill, booked atomically against position + session cash (bookFill).
export const FillInput = t.object('FillInput', {
  sessionId: t.u64(),
  conditionId: t.string(),
  outcome: t.string(),
  // BUY | SELL
  side: t.string(),
  shares: t.f64(),
  price: t.f64(),
  fee: t.f64(),
  // exit plan for a BUY; empty strategy keeps the position's current plan
  strategy: t.string(),
  targetPrice: t.f64(),
  stopPrice: t.f64(),
  // 0 = no time stop
  timeStopMicros: t.i64(),
  // 'reflex' | 'signal' for a BUY; absent = not recorded
  origin: t.option(t.string()),
});

export const PositionMarkInput = t.object('PositionMarkInput', {
  positionId: t.u64(),
  markPrice: t.f64(),
});

// Mark-derived fields only; cash, fees and realized PnL move only via bookFill.
export const SessionMarkInput = t.object('SessionMarkInput', {
  sessionId: t.u64(),
  marks: t.array(PositionMarkInput),
});

export const EquityPointInput = t.object('EquityPointInput', {
  sessionId: t.u64(),
  equityUsd: t.f64(),
  cashUsd: t.f64(),
  exposureUsd: t.f64(),
});

export const AgentInput = t.object('AgentInput', {
  // 0 → insert a new agent
  id: t.u64(),
  name: t.string(),
  generation: t.u32(),
  parentId: t.u64(),
  status: t.string(),
  tier: t.string(),
  niche: t.string(),
  persona: t.string(),
  instructions: t.string(),
  temperature: t.f64(),
  styleTags: t.array(t.string()),
  weight: t.f64(),
  nScored: t.u32(),
  brier: t.f64(),
  logLoss: t.f64(),
  reactionMae: t.f64(),
  directionHit: t.f64(),
  lineageNote: t.string(),
});

export const MemNodeInput = t.object('MemNodeInput', {
  key: t.string(),
  kind: t.string(),
  label: t.string(),
  aliases: t.array(t.string()),
  summary: t.string(),
  sessionId: t.u64(),
  status: t.string(),
  salienceDelta: t.f64(),
  helpfulDelta: t.u32(),
  harmfulDelta: t.u32(),
  // empty array → keep the existing embedding
  embedding: t.array(t.f32()),
});

export const MemEdgeInput = t.object('MemEdgeInput', {
  key: t.string(),
  srcKey: t.string(),
  dstKey: t.string(),
  rel: t.string(),
  weight: t.f64(),
  value: t.f64(),
  lagMin: t.f64(),
  evidence: t.string(),
  sessionId: t.u64(),
  status: t.string(),
});

export const TaskInput = t.object('TaskInput', {
  kind: t.string(),
  sessionId: t.u64(),
  priority: t.i32(),
  // dedupe keys of tasks this one waits on (must already exist)
  dependsOn: t.array(t.string()),
  dedupeKey: t.string(),
  payload: t.string(),
  maxAttempts: t.u32(),
  // 0 → runnable immediately
  notBeforeMicros: t.i64(),
});

export const TaskUsageInput = t.object('TaskUsageInput', {
  model: t.string(),
  tokensIn: t.u32(),
  tokensOut: t.u32(),
  cachedTokens: t.u32(),
  costUsd: t.f64(),
});

export const LlmUsageInput = t.object('LlmUsageInput', {
  route: t.string(),
  model: t.string(),
  calls: t.u32(),
  tokensIn: t.f64(),
  tokensOut: t.f64(),
  cachedTokens: t.f64(),
  thoughtTokens: t.f64(),
  costUsd: t.f64(),
});

export const ActivityInput = t.object('ActivityInput', {
  sessionId: t.u64(),
  level: t.string(),
  kind: t.string(),
  message: t.string(),
  refId: t.string(),
});

export const CalibrationSampleInput = t.object('CalibrationSampleInput', {
  component: t.string(),
  version: t.u32(),
  refId: t.string(),
  prob: t.f64(),
  answer: t.string(),
  state: t.string(),
  outcome: t.option(t.f64()),
});

export const ReflexInput = t.object('ReflexInput', {
  key: t.string(),
  qtype: t.string(),
  instructions: t.string(),
  criteriaKeys: t.array(t.string()),
  criteriaText: t.array(t.string()),
  threshold: t.f64(),
  provider: t.string(),
  version: t.u32(),
  candidateInstructions: t.string(),
  candidateThreshold: t.f64(),
  enabled: t.bool(),
  coachNote: t.string(),
});

export const ReflexStatsInput = t.object('ReflexStatsInput', {
  key: t.string(),
  firedDelta: t.u32(),
  nResolved: t.u32(),
  brier: t.f64(),
  hitRate: t.f64(),
  avgLatencyMs: t.f64(),
});

export const CalibrationOutcomeInput = t.object('CalibrationOutcomeInput', {
  sampleId: t.u64(),
  outcome: t.f64(),
});

export const CalibratorInput = t.object('CalibratorInput', {
  component: t.string(),
  a: t.f64(),
  b: t.f64(),
  n: t.u32(),
  eceBefore: t.f64(),
  eceAfter: t.f64(),
  brierBefore: t.f64(),
  brierAfter: t.f64(),
});

export const OpportunityInput = t.object('OpportunityInput', {
  kind: t.string(),
  conditionId: t.string(),
  title: t.string(),
  score: t.f64(),
  capitalUsd: t.f64(),
  ok: t.bool(),
  reasons: t.array(t.string()),
  detail: t.string(),
});

export const EquityLinkInput = t.object('EquityLinkInput', {
  supplier: t.string(),
  customer: t.string(),
  customerName: t.string(),
  revenueShare: t.option(t.f64()),
  evidence: t.string(),
  source: t.string(),
  asOf: t.timestamp(),
});

export const EquitySignalInput = t.object('EquitySignalInput', {
  ref: t.string(),
  strategy: t.string(),
  ticker: t.string(),
  direction: t.i32(),
  horizonDays: t.u32(),
  score: t.f64(),
  sizeUsd: t.f64(),
  stopPrice: t.f64(),
  reasons: t.array(t.string()),
  orderId: t.string(),
});

export const EquityScoreInput = t.object('EquityScoreInput', {
  ref: t.string(),
  entryPrice: t.f64(),
  realizedReturn: t.f64(),
  excessReturn: t.option(t.f64()),
});

// A hypothetical resting order. Nothing here is ever sent to a venue.
export const ShadowQuoteInput = t.object('ShadowQuoteInput', {
  // caller's idempotency key, e.g. '<policy>:<conditionId>:<outcome>:<placed minute>'
  ref: t.string(),
  policy: t.string(),
  conditionId: t.string(),
  outcome: t.string(),
  side: t.string(),
  price: t.f64(),
  size: t.f64(),
  queueAhead: t.f64(),
  eventId: t.option(t.string()),
});

// Cumulative progress of one quote, so a repeated call changes nothing.
export const ShadowQuoteUpdateInput = t.object('ShadowQuoteUpdateInput', {
  ref: t.string(),
  // total shares filled so far, not the size of the latest fill
  filledShares: t.f64(),
  queueAhead: t.f64(),
  cancel: t.bool(),
});

// Value per filled share against the mid one, five and thirty minutes later.
export const ShadowMarkoutInput = t.object('ShadowMarkoutInput', {
  ref: t.string(),
  markoutOneMin: t.option(t.f64()),
  markoutFiveMin: t.option(t.f64()),
  markoutThirtyMin: t.option(t.f64()),
});

// What one policy earned on one market since its previous accrual.
export const ShadowAccrualInput = t.object('ShadowAccrualInput', {
  policy: t.string(),
  conditionId: t.string(),
  // minutes since the epoch of the last book sample included; picks the UTC day
  // and makes a retry harmless (a sample at or before the stored one is ignored)
  sampleMin: t.u32(),
  minutes: t.u32(),
  // amounts to ADD to the day
  rewardUsd: t.f64(),
  fillPnlUsd: t.f64(),
  markoutUsd: t.f64(),
  // levels as of the sample, which REPLACE the stored ones
  inventoryShares: t.f64(),
  inventoryMarkUsd: t.f64(),
});

export const BacktestRunInput = t.object('BacktestRunInput', {
  id: t.string(),
  strategy: t.string(),
  params: t.string(),
  fromMs: t.i64(),
  toMs: t.i64(),
  trades: t.u32(),
  markets: t.u32(),
  pnlUsd: t.f64(),
  // absent when the sample is too small for an interval
  pnlLowUsd: t.option(t.f64()),
  pnlHighUsd: t.option(t.f64()),
  detail: t.string(),
  // distinct events behind the trades: what the interval is resampled over
  events: t.option(t.u32()),
});

export const PathBandInput = t.object('PathBandInput', {
  conditionId: t.string(),
  // minutes since the epoch of the last price the forecast saw
  madeAtMin: t.u32(),
  horizonMin: t.u32(),
  // 'timesfm-…' | 'naive' | …
  model: t.string(),
  q10: t.f64(),
  q50: t.f64(),
  q90: t.f64(),
  priceAtMade: t.f64(),
});

export const PathBandScoreInput = t.object('PathBandScoreInput', {
  key: t.string(),
  realized: t.f64(),
});

export const EquityOrderInput = t.object('EquityOrderInput', {
  ref: t.string(),
  signalRef: t.string(),
  symbol: t.string(),
  side: t.string(),
  qty: t.f64(),
  mode: t.string(),
  status: t.string(),
  brokerOrderId: t.string(),
  filledQty: t.f64(),
  filledAvgPrice: t.f64(),
  feeUsd: t.f64(),
  exitReason: t.string(),
});

// The outcome of one poll of one feed.
export const FeedPollInput = t.object('FeedPollInput', {
  feed: t.string(),
  ok: t.bool(),
  // why the poll failed; ignored when ok
  error: t.string(),
  itemsDay: t.u32(),
  medianLagSec: t.option(t.f64()),
});

export const DecisionScoreInput = t.object('DecisionScoreInput', {
  decisionRef: t.string(),
  horizon: t.string(),
  entryPrice: t.f64(),
  exitPrice: t.f64(),
  feeUsdPerShare: t.f64(),
  returnPerUsd: t.f64(),
  resolved: t.bool(),
});

export const ConfirmWeightInput = t.object('ConfirmWeightInput', {
  name: t.string(),
  observations: t.u32(),
  markets: t.u32(),
  hitRate: t.f64(),
  low: t.f64(),
  high: t.f64(),
  inUse: t.bool(),
  pairs: t.string(),
});

export const CatalystInput = t.object('CatalystInput', {
  key: t.string(),
  title: t.string(),
  kind: t.string(),
  startsAt: t.timestamp(),
  eventId: t.string(),
  conditionIds: t.array(t.string()),
  source: t.string(),
  sourceUrl: t.string(),
});

// Something a strategy would have bought, recorded at the price it would have paid.
export const ShadowCandidateInput = t.object('ShadowCandidateInput', {
  key: t.string(),
  kind: t.string(),
  conditionId: t.string(),
  eventId: t.string(),
  grp: t.string(),
  outcome: t.string(),
  title: t.string(),
  entryPrice: t.f64(),
  midPrice: t.f64(),
  feePerShare: t.f64(),
  edgeUsd: t.f64(),
  detail: t.string(),
});

export const ShadowSightingInput = t.object('ShadowSightingInput', {
  key: t.string(),
  edgeUsd: t.f64(),
  // the candidate is gone: no later sighting may extend it
  ended: t.bool(),
});

export const ShadowOutcomeInput = t.object('ShadowOutcomeInput', {
  key: t.string(),
  // what one share of the recorded side paid, 0..1
  payout: t.f64(),
  disputed: t.option(t.bool()),
});

export const ShadowSettlementInput = t.object('ShadowSettlementInput', {
  ref: t.string(),
  // what one share of the quoted outcome paid, 0..1
  payout: t.f64(),
});

export const StrategyTrialInput = t.object('StrategyTrialInput', {
  id: t.string(),
  family: t.string(),
  variant: t.string(),
  source: t.string(),
  n: t.u32(),
  clusters: t.u32(),
  effect: t.f64(),
  low: t.option(t.f64()),
  high: t.option(t.f64()),
  pValue: t.option(t.f64()),
  passedRaw: t.bool(),
  passedDeflated: t.bool(),
  detail: t.string(),
});

export const FittedParamInput = t.object('FittedParamInput', {
  key: t.string(),
  kind: t.string(),
  value: t.string(),
  n: t.u32(),
  clusters: t.u32(),
  low: t.option(t.f64()),
  high: t.option(t.f64()),
  inUse: t.bool(),
  detail: t.string(),
});

export const TrialInput = t.object('TrialInput', {
  // 'agent:<id>' | 'reflex:<key>'
  subject: t.string(),
  agentId: t.u64(),
  parentId: t.u64(),
  generation: t.u32(),
  baselineScore: t.f64(),
  candidateScore: t.f64(),
  nEval: t.u32(),
  decision: t.string(),
  mutation: t.string(),
  metric: t.string(),
});

// ───────────────────────────────── tables ─────────────────────────────────

// Control plane
const operator = table(
  { name: 'operator', public: true },
  {
    identity: t.identity().primaryKey(),
    // 'admin'  grants roles, approves live trading, lifts a halt
    // 'engine' writes intelligence, orders and accounting
    // 'member' runs their own sessions
    role: t.string(),
    createdAt: t.timestamp(),
  }
);

// The publisher's way in when nobody is admin, e.g. on a database published
// before `init` recorded one. The table is private and has no reducer, so only
// the database owner can write to it, with SQL:
//   spacetime sql midas "INSERT INTO operator_invite (identity, role) VALUES (0x…, 'admin')"
// The identity gets the role, and the row is deleted, the next time it connects.
const operatorInvite = table(
  { name: 'operator_invite' },
  {
    identity: t.identity().primaryKey(),
    role: t.string(),
  }
);

// Which sessions each identity may read: its own, all of them for an admin or
// engine, and 0 (rows that belong to no session) for anyone with a role. It is
// derived from `operator` and `session` by syncAccess and exists because a row
// rule can only join on an indexed column (see access.ts).
const sessionAccess = table(
  { name: 'session_access', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    viewer: t.identity().index('btree'),
    sessionId: t.u64().index('btree'),
  }
);

const globalFlag = table(
  { name: 'global_flag', public: true },
  {
    key: t.string().primaryKey(),
    value: t.string(),
    updatedAt: t.timestamp(),
  }
);

const session = table(
  { name: 'session', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    owner: t.identity().index('btree'),
    name: t.string(),
    slug: t.string(),
    // 'running' | 'paused' | 'stopped' | 'killed' | 'pending_approval' | 'archived'
    status: t.string(),
    statusReason: t.string(),
    mode: t.string(), // 'paper' | 'live'
    liveApproved: t.bool(),
    bankrollUsd: t.f64(),
    cashUsd: t.f64(),
    equityUsd: t.f64(),
    peakEquityUsd: t.f64(),
    dayStartEquityUsd: t.f64(),
    // UTC day (days since epoch) the day-start baseline belongs to; rolled inside markToMarket
    dayKey: t.u32(),
    realizedPnlUsd: t.f64(),
    feesPaidUsd: t.f64(),
    exposureUsd: t.f64(),
    risk: RiskConfig,
    intel: IntelConfig,
    thesis: t.string(),
    createdAt: t.timestamp(),
    updatedAt: t.timestamp(),
    // per-strategy budgets; empty = none beyond the session-wide limits in `risk`
    strategyCaps: t.array(StrategyCap).default([]),
  }
);

// Which engine worker may size and trade a session right now. An in-process
// mutex cannot see other workers; this row can. A holder that dies simply
// lets the lease run out.
const sessionLease = table(
  { name: 'session_lease', public: true },
  {
    sessionId: t.u64().primaryKey(),
    holder: t.string(),
    expiresAt: t.timestamp(),
  }
);

// The seed folder, stored as rows. kind 'wiki' pages are compiled and kept
// current by the engine (Karpathy-style LLM wiki): raw/ is immutable input,
// wiki/ is the compounding artifact, SCHEMA.md tells agents the conventions.
const seedFile = table(
  { name: 'seed_file', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    sessionId: t.u64().index('btree'),
    path: t.string(),
    kind: t.string(),
    content: t.string(),
    version: t.u32(),
    updatedBy: t.string(), // 'user' | 'engine'
    updatedAt: t.timestamp(),
  }
);

const sessionMarket = table(
  { name: 'session_market', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    sessionId: t.u64().index('btree'),
    conditionId: t.string().index('btree'),
    note: t.string(),
    prior: t.option(t.f64()),
    addedAt: t.timestamp(),
  }
);

// Markets are global: one intelligence pass per market serves every session.
const market = table(
  { name: 'market', public: true },
  {
    conditionId: t.string().primaryKey(),
    marketId: t.string(),
    question: t.string(),
    slug: t.string(),
    description: t.string(),
    category: t.string(),
    endDate: t.string(),
    yesTokenId: t.string(),
    noTokenId: t.string(),
    tickSize: t.f64(),
    minOrderSize: t.f64(),
    negRisk: t.bool(),
    // multi-outcome grouping (for sum-to-one consistency / arbitrage checks)
    eventId: t.string(),
    negRiskMarketId: t.string(),
    outcomeLabel: t.string(),
    // taker fee rate: fee = shares × feeRate × p × (1 − p); makers pay 0
    feeRate: t.f64(),
    active: t.bool(),
    closed: t.bool(),
    resolved: t.bool(),
    outcomeYes: t.option(t.f64()),
    bestBid: t.f64(),
    bestAsk: t.f64(),
    lastPrice: t.f64(),
    volumeDay: t.f64(),
    liquidity: t.f64(),
    // liquidity-reward programme: min order size (shares), max spread from mid (price units), pool (USD/day); 0 = none
    rewardsMinSize: t.f64(),
    rewardsMaxSpread: t.f64(),
    rewardsDailyRate: t.f64(),
    updatedAt: t.timestamp(),
  }
);

const priceBar = table(
  { name: 'price_bar', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    conditionId: t.string().index('btree'),
    ts: t.timestamp(),
    open: t.f64(),
    high: t.f64(),
    low: t.f64(),
    close: t.f64(),
    bid: t.f64(),
    ask: t.f64(),
  }
);

const newsItem = table(
  { name: 'news_item', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    hash: t.string().unique(),
    source: t.string(),
    feed: t.string(),
    title: t.string(),
    summary: t.string(),
    url: t.string(),
    publishedAt: t.timestamp(),
    ingestedAt: t.timestamp(),
    // 'new' | 'triaged' | 'irrelevant' | 'escalated'
    status: t.string().index('btree'),
    urgency: t.f64(),
    sentiment: t.f64(),
    novelty: t.f64(),
    eventType: t.string(),
    entities: t.array(t.string()),
    marketIds: t.array(t.string()),
    triageNote: t.string(),
    // when the reported thing happened, which can be long before it was published; 0 = unknown
    eventMs: t.f64().default(0),
    imageUrl: t.string().default(''),
  }
);

// Artifact plane: a reaction forecast for one (news, market) pair.
const signal = table(
  { name: 'signal', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    ref: t.string().unique(),
    newsId: t.u64().index('btree'),
    conditionId: t.string().index('btree'),
    createdAt: t.timestamp(),
    layer: t.string(), // 'swarm' | 'pro'
    expectedDelta: t.f64(),
    deltaQ10: t.f64(),
    deltaQ90: t.f64(),
    halfLifeMin: t.f64(),
    probYes: t.f64(),
    probMarket: t.f64(),
    confidence: t.f64(),
    disagreement: t.f64(),
    nAgents: t.u32(),
    rationale: t.string(),
    analogCount: t.u32(),
    analogMeanDelta: t.f64(),
    realizedShort: t.option(t.f64()),
    realizedMid: t.option(t.f64()),
    realizedLong: t.option(t.f64()),
    absError: t.option(t.f64()),
    status: t.string(), // 'open' | 'scored'
    // a primary source the search really returned supports the claim
    primarySource: t.bool().default(false),
    sourceCount: t.u32().default(0),
    // which search answered: 'gemini-grounding' | 'perplexity' | 'none' | '' (not recorded)
    evidenceSource: t.string().default(''),
    // what the forecast cost in model and search calls
    costUsd: t.f64().default(0),
  }
);

const agentForecast = table(
  { name: 'agent_forecast', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    signalId: t.u64().index('btree'),
    agentId: t.u64().index('btree'),
    conditionId: t.string(),
    createdAt: t.timestamp(),
    probYes: t.f64(),
    expectedDelta: t.f64(),
    halfLifeMin: t.f64(),
    confidence: t.f64(),
    rationale: t.string(),
    latencyMs: t.u32(),
    brier: t.option(t.f64()),
    reactionErr: t.option(t.f64()),
    model: t.string().default(''),
  }
);

const pathForecast = table(
  { name: 'path_forecast', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    conditionId: t.string().index('btree'),
    createdAt: t.timestamp(),
    baseTs: t.timestamp(),
    stepSec: t.u32(),
    lastPrice: t.f64(),
    point: t.array(t.f64()),
    q10: t.array(t.f64()),
    q90: t.array(t.f64()),
    model: t.string(),
    newsAdjusted: t.bool(),
  }
);

// Evaluation plane: every trade decision with its evaluator verdict.
const decision = table(
  { name: 'decision', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    ref: t.string().unique(),
    sessionId: t.u64().index('btree'),
    conditionId: t.string(),
    signalRef: t.string(),
    createdAt: t.timestamp(),
    action: t.string(),
    strategy: t.string(),
    fairProb: t.f64(),
    marketPrice: t.f64(),
    edge: t.f64(),
    kellyFraction: t.f64(),
    sizeUsd: t.f64(),
    confirmations: t.u32(),
    confidence: t.f64(),
    verdict: t.string(), // 'approved' | 'rejected'
    reasons: t.array(t.string()),
    // 'approved' | 'skip' | 'wait' | 'blocked'; '' on rows from before the codes existed
    status: t.string().default(''),
    // machine codes of `reasons`, same order (packages/core/src/reasons.ts)
    codes: t.array(t.string()).default([]),
    // what was known when it was made: the YES book (0 = none), ages, who agreed
    bestBid: t.f64().default(0),
    bestAsk: t.f64().default(0),
    bookAgeMs: t.f64().default(-1),
    newsAgeMin: t.f64().default(0),
    // 0 = the first decision on this signal; rechecks count up
    attempt: t.u32().default(0),
    confirmedBy: t.array(t.string()).default([]),
    // 'reflex' | 'signal'
    origin: t.string().default(''),
    // the plan of the candidate, kept for rejections too so they can be scored; 0 = none
    targetPrice: t.f64().default(0),
    stopPrice: t.f64().default(0),
    timeStopMicros: t.i64().default(0n),
  }
);

// "order" is an SQL keyword, hence trade_order.
const tradeOrder = table(
  { name: 'trade_order', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    ref: t.string().unique(),
    sessionId: t.u64().index('btree'),
    decisionRef: t.string(),
    conditionId: t.string(),
    tokenId: t.string(),
    outcome: t.string(), // 'YES' | 'NO'
    side: t.string(), // 'BUY' | 'SELL'
    price: t.f64(),
    size: t.f64(),
    // 'pending' | 'open' | 'filled' | 'partial' | 'cancelled' | 'rejected'
    status: t.string(),
    mode: t.string(),
    externalId: t.string(),
    filledSize: t.f64(),
    avgFillPrice: t.f64(),
    feeUsd: t.f64(),
    note: t.string(),
    strategy: t.string(),
    targetPrice: t.f64(),
    stopPrice: t.f64(),
    timeStopMicros: t.i64(),
    queueAhead: t.f64(),
    createdAt: t.timestamp(),
    updatedAt: t.timestamp(),
    // the price it was decided against: the ask for an entry, the triggering mark for an exit; 0 = unknown
    refPrice: t.f64().default(0),
    // '' | 'target' | 'stop' | 'time' | 'reflex' | 'invalidated' | 'resolution' | 'manual'
    exitReason: t.string().default(''),
    origin: t.string().default(''),
  }
);

const position = table(
  { name: 'position', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    sessionId: t.u64().index('btree'),
    conditionId: t.string(),
    outcome: t.string(),
    shares: t.f64(),
    avgPrice: t.f64(),
    costUsd: t.f64(),
    markPrice: t.f64(),
    unrealizedPnlUsd: t.f64(),
    realizedPnlUsd: t.f64(),
    closed: t.bool(),
    // session mode when the position was opened: a paper record never counts as live or the reverse
    mode: t.string(),
    strategy: t.string(),
    targetPrice: t.f64(),
    stopPrice: t.f64(),
    timeStopMicros: t.i64(),
    openedAt: t.timestamp(),
    updatedAt: t.timestamp(),
    // venue event of the market: positions of one event resolve together and count as one bet
    eventId: t.string().default(''),
    // 'reflex' | 'signal' | 'mixed' (added to by the other path) | '' (not recorded)
    origin: t.string().default(''),
  }
);

// One row per fill a live venue reported for one of our orders. The key is what
// makes booking it repeatable: the user channel, the polling pass and a restarted
// engine all report the same fill, and only the first report moves money. Rows
// are never pruned, or an old report would be booked again.
const venueFill = table(
  { name: 'venue_fill', public: true },
  {
    // '<venue trade id>:<venue order id>'; one trade can fill several of our orders
    key: t.string().primaryKey(),
    sessionId: t.u64().index('btree'),
    orderRef: t.string(),
    tradeId: t.string(),
    shares: t.f64(),
    price: t.f64(),
    fee: t.f64(),
    bookedAt: t.timestamp(),
  }
);

const equityPoint = table(
  { name: 'equity_point', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    sessionId: t.u64().index('btree'),
    ts: t.timestamp(),
    equityUsd: t.f64(),
    cashUsd: t.f64(),
    exposureUsd: t.f64(),
  }
);

// The evolving population. instructions is the mutable "genome".
const agent = table(
  { name: 'agent', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    name: t.string(),
    generation: t.u32(),
    parentId: t.u64(),
    status: t.string().index('btree'), // 'active' | 'candidate' | 'retired'
    tier: t.string(), // 'flash' | 'pro'
    niche: t.string(),
    persona: t.string(),
    instructions: t.string(),
    temperature: t.f64(),
    styleTags: t.array(t.string()),
    weight: t.f64(),
    nScored: t.u32(),
    brier: t.f64(),
    logLoss: t.f64(),
    reactionMae: t.f64(),
    directionHit: t.f64(),
    lineageNote: t.string(),
    createdAt: t.timestamp(),
    updatedAt: t.timestamp(),
  }
);

const evolutionTrial = table(
  { name: 'evolution_trial', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    subject: t.string(),
    agentId: t.u64(),
    parentId: t.u64(),
    generation: t.u32(),
    baselineScore: t.f64(),
    candidateScore: t.f64(),
    nEval: t.u32(),
    decision: t.string(), // 'kept' | 'reverted' | 'crash'
    mutation: t.string(),
    metric: t.string(),
    createdAt: t.timestamp(),
  }
);

// Graph plane. Node keys are canonical ('entity:federal-reserve',
// 'market:0xabc…', 'event:news-123', 'lesson:…'). sessionId 0 = global memory.
const memNode = table(
  { name: 'mem_node', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(),
    kind: t.string().index('btree'),
    label: t.string(),
    aliases: t.array(t.string()),
    summary: t.string(),
    sessionId: t.u64().index('btree'),
    status: t.string(), // 'draft' | 'canonical' | 'retracted' | 'merged'
    salience: t.f64(),
    mentionCount: t.u32(),
    // ACE-style playbook counters for lessons: credited only by ground truth
    helpful: t.u32(),
    harmful: t.u32(),
    embedding: t.array(t.f32()),
    createdAt: t.timestamp(),
    updatedAt: t.timestamp(),
  }
);

// Bi-temporal edges: validFrom = when the fact became true in the world,
// createdAt = when we learned it, invalidatedAt = when it stopped being true.
const memEdge = table(
  { name: 'mem_edge', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(),
    src: t.u64().index('btree'),
    dst: t.u64().index('btree'),
    rel: t.string(),
    weight: t.f64(),
    // numeric payload, e.g. realized Δprob for 'moved' edges
    value: t.f64(),
    lagMin: t.f64(),
    evidence: t.string(),
    sessionId: t.u64().index('btree'),
    status: t.string(),
    createdAt: t.timestamp(),
    validFrom: t.timestamp(),
    invalidatedAt: t.option(t.timestamp()),
  }
);

// Execution plane: the synaptic ledger. Workers (any number of engine
// processes) claim runnable tasks under a lease; completion cascades to
// dependents. Nothing is lost when rate limits hit — tasks just wait.
const agentTask = table(
  { name: 'agent_task', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    dedupeKey: t.string().unique(),
    kind: t.string(),
    sessionId: t.u64().index('btree'),
    // 'blocked' | 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
    status: t.string().index('btree'),
    priority: t.i32(),
    deps: t.array(t.u64()),
    payload: t.string(),
    result: t.string(),
    error: t.string(),
    attempts: t.u32(),
    maxAttempts: t.u32(),
    leaseOwner: t.string(),
    leaseUntil: t.timestamp(),
    notBefore: t.timestamp(),
    model: t.string(),
    tokensIn: t.u32(),
    tokensOut: t.u32(),
    cachedTokens: t.u32(),
    costUsd: t.f64(),
    createdAt: t.timestamp(),
    updatedAt: t.timestamp(),
  }
);

const llmUsage = table(
  { name: 'llm_usage', public: true },
  {
    key: t.string().primaryKey(),
    hour: t.timestamp(),
    route: t.string(),
    model: t.string(),
    calls: t.u32(),
    tokensIn: t.f64(),
    tokensOut: t.f64(),
    cachedTokens: t.f64(),
    thoughtTokens: t.f64(),
    costUsd: t.f64(),
  }
);

const engineHeartbeat = table(
  { name: 'engine_heartbeat', public: true },
  {
    workerId: t.string().primaryKey(),
    identity: t.identity(),
    lastSeen: t.timestamp(),
    version: t.string(),
    status: t.string(),
    inflight: t.u32(),
    info: t.string(),
    // always 0: gives the row rule a column to join on
    sessionId: t.u64().index('btree').default(0n),
  }
);

const activity = table(
  { name: 'activity', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    sessionId: t.u64().index('btree'),
    ts: t.timestamp(),
    level: t.string(),
    kind: t.string(),
    message: t.string(),
    refId: t.string(),
  }
);

// Every probabilistic component (System-1 decision models, swarm consensus,
// individual agents) logs (prob, outcome) pairs here; the engine fits a
// Platt/temperature calibrator per component and stores it in `calibrator`.
const calibrationSample = table(
  { name: 'calibration_sample', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    // e.g. 'reflex:news.relevance', 'consensus:reaction', 'agent:12'
    component: t.string().index('btree'),
    // version of the reflex/agent that produced the sample
    version: t.u32(),
    refId: t.string(),
    prob: t.f64(),
    // the raw typed answer (choice key / score) for non-binary reflexes
    answer: t.string(),
    // truncated input snapshot so the coach can replay candidates offline
    state: t.string(),
    outcome: t.option(t.f64()),
    createdAt: t.timestamp(),
    resolvedAt: t.option(t.timestamp()),
    // venue event of the market in refId, stamped by the reducer; '' = no market or not known
    eventId: t.string().default(''),
  }
);

// System-1 reflexes: typed, calibrated fast decisions (Jev / Laya / fallback)
// fired at many levels of the loop. The definition (instructions, criteria,
// threshold) is tuned on a slow timescale by the Gemini Pro coach — the
// skateboarder's cortex tweaking the cerebellum.
const reflex = table(
  { name: 'reflex', public: true },
  {
    key: t.string().primaryKey(), // e.g. 'news.relevance'
    qtype: t.string(), // 'noul' | 'choice' | 'score'
    instructions: t.string(),
    // choice → keys + descriptions; score → ordered level descriptions
    criteriaKeys: t.array(t.string()),
    criteriaText: t.array(t.string()),
    // act when calibrated probability ≥ threshold (noul) / choice prob ≥ threshold
    threshold: t.f64(),
    provider: t.string(), // 'jev' | 'laya' | 'flash' | 'heuristic'
    version: t.u32(),
    // the candidate being trialled by the coach (empty when none)
    candidateInstructions: t.string(),
    candidateThreshold: t.f64(),
    nFired: t.u32(),
    nResolved: t.u32(),
    brier: t.f64(),
    hitRate: t.f64(),
    avgLatencyMs: t.f64(),
    enabled: t.bool(),
    coachNote: t.string(),
    updatedAt: t.timestamp(),
  }
);

const calibrator = table(
  { name: 'calibrator', public: true },
  {
    component: t.string().primaryKey(),
    // calibrated = sigmoid(a * logit(p) + b)
    a: t.f64(),
    b: t.f64(),
    n: t.u32(),
    eceBefore: t.f64(),
    eceAfter: t.f64(),
    brierBefore: t.f64(),
    brierAfter: t.f64(),
    updatedAt: t.timestamp(),
  }
);

// Structural opportunities found by the scanners (liquidity-reward quoting,
// near-certain carry). A row is an estimate to look at, never a booked result:
// reward income in particular is a model of a payout nobody has received.
const opportunity = table(
  { name: 'opportunity', public: true },
  {
    // '<kind>:<conditionId>'
    key: t.string().primaryKey(),
    // 'reward' | 'carry'
    kind: t.string().index('btree'),
    conditionId: t.string(),
    title: t.string(),
    // reward: estimated USD/day for the modelled quote; carry: annualized yield
    score: t.f64(),
    // capital the estimate assumes, USD
    capitalUsd: t.f64(),
    ok: t.bool(),
    reasons: t.array(t.string()),
    // JSON with the numbers behind the score
    detail: t.string(),
    updatedAt: t.timestamp(),
  }
);

// Equities research plane. Links are supplier → customer relationships read
// from SEC filings; signals are rule-based candidates recorded before the
// fact and scored later against realized prices (ground truth only).
const equityLink = table(
  { name: 'equity_link', public: true },
  {
    // '<supplier>|<customer>|<source>'
    key: t.string().primaryKey(),
    supplier: t.string().index('btree'),
    // ticker, or '' when the filing's customer name could not be matched
    customer: t.string(),
    customerName: t.string(),
    // share of the supplier's revenue, 0..1; undefined when the filing gives none
    revenueShare: t.option(t.f64()),
    evidence: t.string(),
    // filing accession number
    source: t.string(),
    // filing date: the link is known from this moment, not before
    asOf: t.timestamp(),
    createdAt: t.timestamp(),
  }
);

const equitySignal = table(
  { name: 'equity_signal', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    ref: t.string().unique(),
    // 'supply' | 'ipo'
    strategy: t.string().index('btree'),
    ticker: t.string(),
    // 1 long, 0 = recorded but blocked by a rule
    direction: t.i32(),
    horizonDays: t.u32(),
    score: t.f64(),
    sizeUsd: t.f64(),
    stopPrice: t.f64(),
    reasons: t.array(t.string()),
    // broker order id when a paper order was sent, '' otherwise
    orderId: t.string(),
    createdAt: t.timestamp(),
    // filled in by the scorer once the horizon has passed
    entryPrice: t.option(t.f64()),
    realizedReturn: t.option(t.f64()),
    excessReturn: t.option(t.f64()),
    scoredAt: t.option(t.timestamp()),
  }
);

// Orders behind equity signals: one row per order, so a round trip is an entry
// row and an exit row sharing `signalRef`. Paper account or simulation only.
const equityOrder = table(
  { name: 'equity_order', public: true },
  {
    // deterministic from the signal, e.g. '<signalRef>:entry', and sent to the
    // broker as the client order id so a retry cannot submit twice
    ref: t.string().primaryKey(),
    signalRef: t.string().index('btree'),
    symbol: t.string(),
    side: t.string(), // 'BUY' | 'SELL'
    qty: t.f64(),
    // 'pending' | 'submitted' | 'partial' | 'filled' | 'cancelled' | 'rejected' | 'expired'
    status: t.string(),
    // '' until the broker has answered, and always '' for a simulated order
    brokerOrderId: t.string(),
    filledQty: t.f64(),
    filledAvgPrice: t.f64(),
    submittedAt: t.timestamp(),
    // when the order reached a final status
    closedAt: t.option(t.timestamp()),
    // on exit orders: 'horizon' | 'stop' | 'reversed'; '' on entries
    exitReason: t.string(),
    // 'paper' = the broker's paper account, 'sim' = filled from daily bars
    mode: t.string(),
    feeUsd: t.f64(),
    updatedAt: t.timestamp(),
    // always 0: gives the row rule a column to join on
    sessionId: t.u64().index('btree').default(0n),
  }
);

// Reward-quoting shadow book: orders that were never sent, filled from the
// real trade tape, to learn whether quoting for rewards pays after adverse
// fills. Every number in these two tables is hypothetical.
const shadowQuote = table(
  { name: 'shadow_quote', public: true },
  {
    ref: t.string().primaryKey(),
    // which quoting rule placed it, so rules can be compared side by side
    policy: t.string(),
    conditionId: t.string().index('btree'),
    outcome: t.string(), // 'YES' | 'NO'
    side: t.string(), // 'BUY' | 'SELL'
    price: t.f64(),
    size: t.f64(),
    // shares at this price still ahead of us in the queue
    queueAhead: t.f64(),
    placedAt: t.timestamp(),
    status: t.string().index('btree'), // 'open' | 'filled' | 'cancelled'
    filledShares: t.f64(),
    // time of the first fill; a quote cancelled after a partial fill keeps it
    filledAt: t.option(t.timestamp()),
    markoutOneMin: t.option(t.f64()),
    markoutFiveMin: t.option(t.f64()),
    markoutThirtyMin: t.option(t.f64()),
    updatedAt: t.timestamp(),
    eventId: t.string().default(''),
    // filled shares × (payout − price), written once when the market resolves
    settledPnlUsd: t.option(t.f64()).default(undefined),
  }
);

const shadowQuoteDay = table(
  { name: 'shadow_quote_day', public: true },
  {
    // '<utcDay>:<policy>:<conditionId>'
    key: t.string().primaryKey(),
    utcDay: t.u32().index('btree'),
    policy: t.string(),
    conditionId: t.string(),
    // net = rewardUsd + fillPnlUsd + inventoryMarkUsd; markoutUsd explains it, never add it
    rewardUsd: t.f64(),
    fillPnlUsd: t.f64(),
    markoutUsd: t.f64(),
    // YES minus NO shares held at the last sample
    inventoryShares: t.f64(),
    // unrealized: inventory at the bid minus what it cost
    inventoryMarkUsd: t.f64(),
    minutesQuoted: t.u32(),
    lastSampleMin: t.u32(),
    updatedAt: t.timestamp(),
  }
);

// One finished backtest. The interval is part of the result: a point estimate
// without it says nothing about an edge.
const backtestRun = table(
  { name: 'backtest_run', public: true },
  {
    id: t.string().primaryKey(),
    strategy: t.string().index('btree'),
    params: t.string(), // JSON
    // period of history replayed
    fromMs: t.i64(),
    toMs: t.i64(),
    trades: t.u32(),
    markets: t.u32(),
    pnlUsd: t.f64(),
    pnlLowUsd: t.option(t.f64()),
    pnlHighUsd: t.option(t.f64()),
    detail: t.string(), // JSON
    createdAt: t.timestamp(),
    // 0 = not counted (runs from before events were the cluster)
    events: t.u32().default(0),
  }
);

// One price band at one horizon, stored before the fact and scored once
// against the realized price. path_forecast holds the whole path for the chart
// and the trade gate but only for two days; these rows are what says whether
// its 10–90% band really contains 80% of outcomes.
const pathBand = table(
  { name: 'path_band', public: true },
  {
    // '<conditionId>:<madeAtMin>:<horizonMin>:<model>'
    key: t.string().primaryKey(),
    conditionId: t.string().index('btree'),
    madeAtMin: t.u32(),
    horizonMin: t.u32(),
    model: t.string(),
    q10: t.f64(),
    q50: t.f64(),
    q90: t.f64(),
    priceAtMade: t.f64(),
    createdAt: t.timestamp(),
    realized: t.option(t.f64()),
    scoredAt: t.option(t.timestamp()),
  }
);

// The running width of the recalibrated random-walk band, one row per horizon.
// It moves only when a band drawn with it is scored (scorePathBands): up after a
// miss, down after a hit, so that misses settle at the nominal rate.
const bandScale = table(
  { name: 'band_scale', public: true },
  {
    // '<model>:<horizonMin>'
    key: t.string().primaryKey(),
    model: t.string(),
    horizonMin: t.u32(),
    // multiplies the log-odds half-width
    scale: t.f64(),
    n: t.u32(),
    misses: t.u32(),
    updatedAt: t.timestamp(),
  }
);

// What a decision would have returned, approved or not. Hypothetical by
// construction: it says what a gate saved or cost and is never a result.
const decisionScore = table(
  { name: 'decision_score', public: true },
  {
    decisionRef: t.string().primaryKey(),
    sessionId: t.u64().index('btree'),
    horizon: t.string(), // 'time' | 'resolution'
    entryPrice: t.f64(),
    exitPrice: t.f64(),
    feeUsdPerShare: t.f64(),
    returnPerUsd: t.f64(),
    resolved: t.bool(),
    scoredAt: t.timestamp(),
  }
);

// How often each confirmation was right about the direction, one observation
// per market, from realized prices only.
const confirmWeight = table(
  { name: 'confirm_weight', public: true },
  {
    name: t.string().primaryKey(),
    observations: t.u32(),
    markets: t.u32(),
    hitRate: t.f64(),
    low: t.f64(),
    high: t.f64(),
    // false = too little evidence, the constant in the code applies
    inUse: t.bool(),
    pairs: t.string(), // JSON: correlation of being right with each other confirmation
    updatedAt: t.timestamp(),
  }
);

// Scheduled events that can decide a market: a reaction trade must be over before one starts.
const catalyst = table(
  { name: 'catalyst', public: true },
  {
    // '<source>:<id>'
    key: t.string().primaryKey(),
    title: t.string(),
    kind: t.string(), // 'macro' | 'sports' | 'legal' | 'election' | 'earnings' | 'other'
    startsAt: t.timestamp(),
    eventId: t.string(),
    conditionIds: t.array(t.string()),
    source: t.string(),
    sourceUrl: t.string(),
    retrievedAt: t.timestamp(),
  }
);

// Trades that were never made, written down when they were found and scored once
// from the venue's payout. `opportunity` is replaced on every scan; these rows
// stay, because the evidence is what was known at the time.
const shadowCandidate = table(
  { name: 'shadow_candidate', public: true },
  {
    // premium and carry: '<kind>:<conditionId>'; violation: '<kind>:<structure>:<first seen minute>'
    key: t.string().primaryKey(),
    kind: t.string().index('btree'), // 'premium' | 'carry' | 'violation'
    conditionId: t.string(),
    eventId: t.string(),
    // what the rows are compared by, e.g. the reflex's verdict on a carry candidate
    grp: t.string(),
    outcome: t.string(), // side that would have been bought
    title: t.string(),
    entryPrice: t.f64(), // real ask of that side when found
    midPrice: t.f64(), // its midpoint at the same moment
    feePerShare: t.f64(),
    edgeUsd: t.f64(), // violation: largest profit at depth seen so far
    detail: t.string(), // JSON
    status: t.string().index('btree'), // 'open' | 'ended' | 'scored'
    foundAt: t.timestamp(),
    lastSeenAt: t.timestamp(),
    seenCount: t.u32(),
    payout: t.option(t.f64()),
    netPerShare: t.option(t.f64()), // payout − entryPrice − feePerShare
    disputed: t.option(t.bool()),
    scoredAt: t.option(t.timestamp()),
  }
);

// Every variant that was ever tried, kept or not. The bar a winner has to clear
// rises with the number of rows in its family.
const strategyTrial = table(
  { name: 'strategy_trial', public: true },
  {
    id: t.string().primaryKey(),
    family: t.string().index('btree'),
    variant: t.string(),
    source: t.string(), // 'backtest' | 'evolution' | 'shadow' | 'fit'
    n: t.u32(),
    clusters: t.u32(),
    effect: t.f64(),
    low: t.option(t.f64()),
    high: t.option(t.f64()),
    pValue: t.option(t.f64()),
    // judged alone at 95%, and against the count of its family
    passedRaw: t.bool(),
    passedDeflated: t.bool(),
    detail: t.string(), // JSON
    createdAt: t.timestamp(),
  }
);

// Parameters fitted from resolved questions (pool weights, market weight per
// bucket). `inUse` is false until the fit has beaten the default out of sample.
const fittedParam = table(
  { name: 'fitted_param', public: true },
  {
    key: t.string().primaryKey(),
    kind: t.string().index('btree'), // 'pool' | 'blend' | 'extremize' | 'evidence'
    value: t.string(), // JSON
    n: t.u32(),
    clusters: t.u32(),
    low: t.option(t.f64()),
    high: t.option(t.f64()),
    inUse: t.bool(),
    detail: t.string(), // JSON
    updatedAt: t.timestamp(),
  }
);

// Ledger against venue, per live session and day: the evidence that resting
// live orders would be booked correctly.
const reconcileDay = table(
  { name: 'reconcile_day', public: true },
  {
    // '<utcDay>:<sessionId>'
    key: t.string().primaryKey(),
    sessionId: t.u64().index('btree'),
    utcDay: t.u32(),
    checks: t.u32(),
    mismatches: t.u32(),
    venueFills: t.u32(),
    updatedAt: t.timestamp(),
  }
);

const feedHealth = table(
  { name: 'feed_health', public: true },
  {
    feed: t.string().primaryKey(),
    // absent = never succeeded
    lastOkAt: t.option(t.timestamp()),
    consecutiveFailures: t.u32(),
    itemsDay: t.u32(),
    // published → ingested; absent when nothing arrived to measure
    medianLagSec: t.option(t.f64()),
    // start of the current run of failures; absent while healthy
    failingSince: t.option(t.timestamp()),
    lastError: t.string(),
    updatedAt: t.timestamp(),
  }
);

// Scheduled housekeeping: lease reaping + retention.
const housekeepingTimer = table(
  { name: 'housekeeping_timer' },
  {
    scheduledId: t.u64().primaryKey().autoInc(),
    scheduledAt: t.scheduleAt(),
    job: t.string(),
  }
);

const spacetimedb = schema({
  operator,
  operatorInvite,
  sessionAccess,
  globalFlag,
  session,
  sessionLease,
  seedFile,
  sessionMarket,
  market,
  priceBar,
  newsItem,
  signal,
  agentForecast,
  pathForecast,
  decision,
  tradeOrder,
  venueFill,
  position,
  equityPoint,
  agent,
  evolutionTrial,
  memNode,
  memEdge,
  agentTask,
  llmUsage,
  engineHeartbeat,
  activity,
  calibrationSample,
  calibrator,
  reflex,
  opportunity,
  equityLink,
  equitySignal,
  equityOrder,
  shadowQuote,
  shadowQuoteDay,
  backtestRun,
  pathBand,
  bandScale,
  decisionScore,
  confirmWeight,
  catalyst,
  shadowCandidate,
  strategyTrial,
  fittedParam,
  reconcileDay,
  feedHealth,
  housekeepingTimer,
});

export default spacetimedb;
export { housekeepingTimer };
export const operatorRow = operator.rowType;

// Row types of the tables that make up the record (see restoreRecord).
export const recordRows = {
  session: session.rowType,
  seedFile: seedFile.rowType,
  sessionMarket: sessionMarket.rowType,
  market: market.rowType,
  newsItem: newsItem.rowType,
  signal: signal.rowType,
  agentForecast: agentForecast.rowType,
  decision: decision.rowType,
  tradeOrder: tradeOrder.rowType,
  venueFill: venueFill.rowType,
  position: position.rowType,
  equityPoint: equityPoint.rowType,
  agent: agent.rowType,
  evolutionTrial: evolutionTrial.rowType,
  memNode: memNode.rowType,
  memEdge: memEdge.rowType,
  llmUsage: llmUsage.rowType,
  calibrationSample: calibrationSample.rowType,
  calibrator: calibrator.rowType,
  reflex: reflex.rowType,
  equityLink: equityLink.rowType,
  equitySignal: equitySignal.rowType,
  equityOrder: equityOrder.rowType,
  shadowQuote: shadowQuote.rowType,
  shadowQuoteDay: shadowQuoteDay.rowType,
  backtestRun: backtestRun.rowType,
  pathBand: pathBand.rowType,
  bandScale: bandScale.rowType,
  decisionScore: decisionScore.rowType,
  shadowCandidate: shadowCandidate.rowType,
  strategyTrial: strategyTrial.rowType,
  fittedParam: fittedParam.rowType,
  reconcileDay: reconcileDay.rowType,
};
