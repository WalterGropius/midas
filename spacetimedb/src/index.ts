// MIDAS — SpacetimeDB reducers.
//
// Reducers are transactional and deterministic: no network, no clocks, no
// Math.random. Time comes from ctx.timestamp, identity from ctx.sender.
// Clients (the Next.js UI, engine workers) read everything via subscriptions,
// limited to the rows access.ts lets them see.
//
// Every reducer a client can call starts with one of the require… checks below,
// before it looks at anything else. apps/engine/test/access.test.ts holds the
// reducer × role table and fails for a reducer that is not in it.
import spacetimedb, {
  ActivityInput,
  AgentForecastInput,
  AgentForecastScoreInput,
  AgentInput,
  BacktestRunInput,
  CalibrationOutcomeInput,
  CalibrationSampleInput,
  CalibratorInput,
  DecisionInput,
  EquityLinkInput,
  EquityOrderInput,
  EquityPointInput,
  EquityScoreInput,
  EquitySignalInput,
  FeedPollInput,
  OpportunityInput,
  IntelConfig,
  LlmUsageInput,
  MarketInput,
  MemEdgeInput,
  MemNodeInput,
  NewsInput,
  NewsTriageInput,
  OrderInput,
  PathBandInput,
  PathBandScoreInput,
  PathForecastInput,
  FillInput,
  SessionMarkInput,
  PriceBarInput,
  ReflexInput,
  ReflexStatsInput,
  RiskConfig,
  SeedFileInput,
  SessionMarketInput,
  ShadowAccrualInput,
  ShadowMarkoutInput,
  ShadowQuoteInput,
  ShadowQuoteUpdateInput,
  SignalInput,
  SignalScoreInput,
  StrategyCap,
  TaskInput,
  TaskUsageInput,
  TrialInput,
  housekeepingTimer,
  recordRows,
  CatalystInput,
  ConfirmWeightInput,
  DecisionScoreInput,
  FittedParamInput,
  ShadowCandidateInput,
  ShadowOutcomeInput,
  ShadowSettlementInput,
  ShadowSightingInput,
  StrategyTrialInput,
} from './schema';
import { t, SenderError, type InferSchema, type ReducerCtx } from 'spacetimedb/server';
import { ScheduleAt, Timestamp, type Identity, type Infer } from 'spacetimedb';

export { default } from './schema';
export * from './access';

type Ctx = ReducerCtx<InferSchema<typeof spacetimedb>>;

const MICROS_PER_SEC = 1_000_000n;
const SESSION_STATUSES = ['running', 'paused', 'stopped', 'killed', 'pending_approval', 'archived'];
const ROLES = ['admin', 'engine', 'member'];
const TASK_TERMINAL = ['done', 'failed', 'cancelled'];
const EQUITY_ORDER_FINAL = ['filled', 'cancelled', 'rejected', 'expired'];
// in the order an order moves through them
const EQUITY_ORDER_STATUSES = ['pending', 'submitted', 'partial', ...EQUITY_ORDER_FINAL];
// strategies that open positions in a session, i.e. the ones a cap can apply to
const CAPPABLE_STRATEGIES = ['reaction', 'value', 'arb', 'carry'];

// ───────────────────────────── helpers (not exported) ─────────────────────────────

// prefix of the status reason the engine writes when it pauses on the daily-loss limit
const DAILY_LOSS_REASON = 'daily loss limit';
const DECISION_STATUSES = ['approved', 'skip', 'wait', 'blocked'];
const CATALYST_KINDS = ['macro', 'sports', 'legal', 'election', 'earnings', 'other'];
// The recalibrated band (path_band.model) and its learning rule: after each
// score the log of the width moves by rate × (missed − nominal miss rate), the
// adaptive conformal update of Gibbs & Candès (2021).
const ADAPTIVE_BAND = 'walk-adaptive';
// 0.005 replays better than 0.02 at the same coverage (docs/research/2026-12-29-bands.md)
const ADAPTIVE_RATE = 0.005;
const ADAPTIVE_MISS_RATE = 0.2;

function utcDay(ctx: Ctx): number {
  return Number(ctx.timestamp.microsSinceUnixEpoch / (86_400n * MICROS_PER_SEC));
}

function now(ctx: Ctx): bigint {
  return ctx.timestamp.microsSinceUnixEpoch;
}

function ts(micros: bigint): Timestamp {
  return new Timestamp(micros);
}

function operatorRole(ctx: Ctx): string | undefined {
  return ctx.db.operator.identity.find(ctx.sender)?.role;
}

function requireAdmin(ctx: Ctx) {
  if (operatorRole(ctx) !== 'admin') throw new SenderError('admin only');
}

// Engine reducers write intelligence, orders and accounting. Admins may also
// call them (manual repair from the CLI).
function requireEngine(ctx: Ctx) {
  const role = operatorRole(ctx);
  if (role !== 'engine' && role !== 'admin') throw new SenderError('engine only');
}

function isEngine(ctx: Ctx): boolean {
  const role = operatorRole(ctx);
  return role === 'engine' || role === 'admin';
}

// Anyone can connect, so an identity means nothing until an admin gives it a role.
function requireRole(ctx: Ctx) {
  if (!operatorRole(ctx)) throw new SenderError('this identity has no role: an admin has to grant one (Settings → Operators)');
}

function requireSession(ctx: Ctx, sessionId: bigint) {
  const s = ctx.db.session.id.find(sessionId);
  if (!s) throw new SenderError(`session ${sessionId} not found`);
  return s;
}

// The role is checked as well, so revoking it also takes away control of the
// sessions that identity created.
function requireOwner(ctx: Ctx, sessionId: bigint) {
  requireRole(ctx);
  const s = requireSession(ctx, sessionId);
  if (!s.owner.equals(ctx.sender)) throw new SenderError('not your session');
  return s;
}

function requireOwnerOrEngine(ctx: Ctx, sessionId: bigint) {
  return isEngine(ctx) ? requireSession(ctx, sessionId) : requireOwner(ctx, sessionId);
}

/**
 * Brings one identity's session_access rows in line with its role and the
 * sessions it owns. Called wherever either changes, and on connect, which is
 * what fills the table on a database that was published before it existed.
 */
function syncAccess(ctx: Ctx, viewer: Identity) {
  const role = ctx.db.operator.identity.find(viewer)?.role;
  const want = new Set<bigint>(role ? [0n] : []);
  const all = role === 'admin' || role === 'engine';
  for (const s of all ? ctx.db.session.iter() : ctx.db.session.owner.filter(viewer)) want.add(s.id);
  for (const a of [...ctx.db.sessionAccess.viewer.filter(viewer)]) {
    if (!want.delete(a.sessionId)) ctx.db.sessionAccess.id.delete(a.id);
  }
  for (const sessionId of want) ctx.db.sessionAccess.insert({ id: 0n, viewer, sessionId });
}

/** After sessions were added: their owners, and everyone who sees all sessions. */
function syncAccessForNewSessions(ctx: Ctx, owners: Identity[]) {
  const viewers = new Map(owners.map(o => [o.toHexString(), o]));
  for (const o of ctx.db.operator.iter()) if (o.role !== 'member') viewers.set(o.identity.toHexString(), o.identity);
  for (const v of viewers.values()) syncAccess(ctx, v);
}

function requireAnotherAdmin(ctx: Ctx, than: Identity) {
  if (ctx.db.operator.identity.find(than)?.role !== 'admin') return;
  const others = [...ctx.db.operator.iter()].some(o => o.role === 'admin' && !o.identity.equals(than));
  if (!others) throw new SenderError('that is the last admin: make another identity admin first');
}

function shortId(identity: Identity): string {
  return `${identity.toHexString().slice(0, 12)}…`;
}

function setRole(ctx: Ctx, identity: Identity, role: string) {
  const existing = ctx.db.operator.identity.find(identity);
  if (existing) ctx.db.operator.identity.update({ ...existing, role });
  else ctx.db.operator.insert({ identity, role, createdAt: ctx.timestamp });
  syncAccess(ctx, identity);
}

function clamp(x: number, lo: number, hi: number): number {
  if (!Number.isFinite(x)) return lo;
  return Math.min(hi, Math.max(lo, x));
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'session'
  );
}

function sanitizeCaps(caps: Infer<typeof StrategyCap>[]): Infer<typeof StrategyCap>[] {
  const byStrategy = new Map<string, number>();
  for (const c of caps) {
    // a cap on a misspelt name would silently limit nothing
    if (!CAPPABLE_STRATEGIES.includes(c.strategy)) throw new SenderError(`strategy cap: unknown strategy "${c.strategy}"`);
    // clamp turns a non-number into 0, so an unreadable cap allows nothing; of two caps the lower one holds
    byStrategy.set(c.strategy, Math.min(byStrategy.get(c.strategy) ?? 1, clamp(c.maxPct, 0, 1)));
  }
  return [...byStrategy].map(([strategy, maxPct]) => ({ strategy, maxPct }));
}

function sanitizeRisk(r: Infer<typeof RiskConfig>): Infer<typeof RiskConfig> {
  // 'both' means the two signal strategies plus arbitrage, as it always has; carry is opt-in by name
  const strategy = ['reaction', 'value', 'arb', 'carry', 'both'].includes(r.strategy) ? r.strategy : 'both';
  return {
    kellyFraction: clamp(r.kellyFraction, 0, 1),
    maxPositionPct: clamp(r.maxPositionPct, 0, 1),
    maxGrossExposurePct: clamp(r.maxGrossExposurePct, 0, 1),
    maxDailyLossPct: clamp(r.maxDailyLossPct, 0, 1),
    maxDrawdownPct: clamp(r.maxDrawdownPct, 0, 1),
    minEdge: clamp(r.minEdge, 0, 0.5),
    maxSpread: clamp(r.maxSpread, 0, 1),
    modelTrust: clamp(r.modelTrust, 0, 1),
    maxOpenPositions: Math.max(0, Math.min(200, r.maxOpenPositions)),
    strategy,
  };
}

function sanitizeIntel(i: Infer<typeof IntelConfig>): Infer<typeof IntelConfig> {
  return {
    swarmSize: Math.max(1, Math.min(32, i.swarmSize)),
    proCallsPerHour: Math.max(0, Math.min(600, i.proCallsPerHour)),
    escalateEdge: clamp(i.escalateEdge, 0, 1),
    escalateDisagreement: clamp(i.escalateDisagreement, 0, 10),
    dailyLlmBudgetUsd: clamp(i.dailyLlmBudgetUsd, 0, 100_000),
  };
}

function logActivity(
  ctx: Ctx,
  sessionId: bigint,
  level: string,
  kind: string,
  message: string,
  refId = ''
) {
  ctx.db.activity.insert({
    id: 0n,
    sessionId,
    ts: ctx.timestamp,
    level,
    kind,
    message: message.slice(0, 2000),
    refId,
  });
}

function upsertSeedFileRow(
  ctx: Ctx,
  sessionId: bigint,
  path: string,
  kind: string,
  content: string,
  updatedBy: string
) {
  const clean = path.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.includes('..')) throw new SenderError(`bad path: ${path}`);
  if (content.length > 200_000) throw new SenderError(`${clean}: file too large`);
  for (const f of ctx.db.seedFile.sessionId.filter(sessionId)) {
    if (f.path === clean) {
      ctx.db.seedFile.id.update({
        ...f,
        kind,
        content,
        version: f.version + 1,
        updatedBy,
        updatedAt: ctx.timestamp,
      });
      return;
    }
  }
  ctx.db.seedFile.insert({
    id: 0n,
    sessionId,
    path: clean,
    kind,
    content,
    version: 1,
    updatedBy,
    updatedAt: ctx.timestamp,
  });
}

function addSessionMarketRow(ctx: Ctx, sessionId: bigint, m: Infer<typeof SessionMarketInput>) {
  const conditionId = m.conditionId.trim();
  if (!conditionId) return;
  for (const existing of ctx.db.sessionMarket.sessionId.filter(sessionId)) {
    if (existing.conditionId === conditionId) return;
  }
  ctx.db.sessionMarket.insert({
    id: 0n,
    sessionId,
    conditionId,
    note: m.note.slice(0, 4000),
    prior: m.prior === undefined ? undefined : clamp(m.prior, 0.001, 0.999),
    addedAt: ctx.timestamp,
  });
}

function enqueueTask(ctx: Ctx, task: Infer<typeof TaskInput>) {
  if (!task.dedupeKey) throw new SenderError('task.dedupeKey required');
  if (ctx.db.agentTask.dedupeKey.find(task.dedupeKey)) return; // idempotent
  const deps: bigint[] = [];
  let cancelled = false;
  for (const key of task.dependsOn) {
    const dep = ctx.db.agentTask.dedupeKey.find(key);
    if (!dep) continue; // unknown dependency: treat as satisfied
    if (dep.status === 'done') continue;
    if (dep.status === 'failed' || dep.status === 'cancelled') cancelled = true;
    else deps.push(dep.id);
  }
  const t0 = now(ctx);
  const notBefore = task.notBeforeMicros > t0 ? task.notBeforeMicros : t0;
  ctx.db.agentTask.insert({
    id: 0n,
    dedupeKey: task.dedupeKey,
    kind: task.kind,
    sessionId: task.sessionId,
    status: cancelled ? 'cancelled' : deps.length > 0 ? 'blocked' : 'pending',
    priority: task.priority,
    deps,
    payload: task.payload,
    result: '',
    error: cancelled ? 'dependency failed' : '',
    attempts: 0,
    maxAttempts: Math.max(1, task.maxAttempts),
    leaseOwner: '',
    leaseUntil: ctx.timestamp,
    notBefore: ts(notBefore),
    model: '',
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
    costUsd: 0,
    createdAt: ctx.timestamp,
    updatedAt: ctx.timestamp,
  });
}

// Falling dominoes: unblock tasks whose last dependency just finished.
function releaseDependents(ctx: Ctx, doneId: bigint) {
  for (const blocked of [...ctx.db.agentTask.status.filter('blocked')]) {
    if (!blocked.deps.includes(doneId)) continue;
    const deps = blocked.deps.filter((d: bigint) => d !== doneId);
    ctx.db.agentTask.id.update({
      ...blocked,
      deps,
      status: deps.length === 0 ? 'pending' : 'blocked',
      updatedAt: ctx.timestamp,
    });
  }
}

function cancelDependents(ctx: Ctx, failedId: bigint) {
  const queue: bigint[] = [failedId];
  while (queue.length > 0) {
    const id = queue.pop()!;
    for (const blocked of [...ctx.db.agentTask.status.filter('blocked')]) {
      if (!blocked.deps.includes(id)) continue;
      ctx.db.agentTask.id.update({
        ...blocked,
        status: 'cancelled',
        error: `dependency ${id} failed`,
        updatedAt: ctx.timestamp,
      });
      queue.push(blocked.id);
    }
  }
}

function hourBucket(micros: bigint): bigint {
  const hour = 3600n * MICROS_PER_SEC;
  return (micros / hour) * hour;
}

// ─────────────────────────────── lifecycle ───────────────────────────────

export const init = spacetimedb.init(ctx => {
  ctx.db.housekeepingTimer.insert({
    scheduledId: 0n,
    scheduledAt: ScheduleAt.interval(30n * MICROS_PER_SEC),
    job: 'reap',
  });
  ctx.db.housekeepingTimer.insert({
    scheduledId: 0n,
    scheduledAt: ScheduleAt.interval(3600n * MICROS_PER_SEC),
    job: 'prune',
  });
  ctx.db.globalFlag.insert({ key: 'halt_all', value: 'false', updatedAt: ctx.timestamp });
  // Here the sender is the identity that published the module: it is the first
  // admin, and every other role is granted by an admin.
  setRole(ctx, ctx.sender, 'admin');
});

export const onConnect = spacetimedb.clientConnected(ctx => {
  const invite = ctx.db.operatorInvite.identity.find(ctx.sender);
  if (invite && ROLES.includes(invite.role)) {
    ctx.db.operatorInvite.identity.delete(ctx.sender);
    setRole(ctx, ctx.sender, invite.role);
    logActivity(ctx, 0n, 'warn', 'operator', `${invite.role}: ${shortId(ctx.sender)} by invitation of the database owner`);
    return;
  }
  syncAccess(ctx, ctx.sender);
});

export const onDisconnect = spacetimedb.clientDisconnected(_ctx => {});

export const housekeeping = spacetimedb.reducer(
  { onSchedule: housekeepingTimer },
  { timer: housekeepingTimer.rowType },
  (ctx, { timer }) => {
    const t0 = now(ctx);
    if (timer.job === 'reap') {
      // Leases that expired belong to dead or stuck workers: requeue.
      for (const task of [...ctx.db.agentTask.status.filter('running')]) {
        if (task.leaseUntil.microsSinceUnixEpoch >= t0) continue;
        const exhausted = task.attempts >= task.maxAttempts;
        ctx.db.agentTask.id.update({
          ...task,
          status: exhausted ? 'failed' : 'pending',
          error: `lease expired (worker ${task.leaseOwner})`,
          leaseOwner: '',
          updatedAt: ctx.timestamp,
        });
        if (exhausted) cancelDependents(ctx, task.id);
      }
      return;
    }
    if (timer.job === 'prune') {
      const day = 86_400n * MICROS_PER_SEC;
      for (const status of TASK_TERMINAL) {
        for (const task of [...ctx.db.agentTask.status.filter(status)]) {
          if (t0 - task.updatedAt.microsSinceUnixEpoch > 7n * day) ctx.db.agentTask.id.delete(task.id);
        }
      }
      for (const a of [...ctx.db.activity.iter()]) {
        if (t0 - a.ts.microsSinceUnixEpoch > 3n * day) ctx.db.activity.id.delete(a.id);
      }
      for (const b of [...ctx.db.priceBar.iter()]) {
        if (t0 - b.ts.microsSinceUnixEpoch > 14n * day) ctx.db.priceBar.id.delete(b.id);
      }
      for (const p of [...ctx.db.pathForecast.iter()]) {
        if (t0 - p.createdAt.microsSinceUnixEpoch > 2n * day) ctx.db.pathForecast.id.delete(p.id);
      }
      for (const h of [...ctx.db.engineHeartbeat.iter()]) {
        if (t0 - h.lastSeen.microsSinceUnixEpoch > day) ctx.db.engineHeartbeat.workerId.delete(h.workerId);
      }
      for (const c of [...ctx.db.calibrationSample.iter()]) {
        // Resolution evidence is kept until it resolves and for a year after:
        // deleting slow markets would bias the readiness sample toward fast ones.
        const keepDays = c.component.endsWith(':resolution') ? 365n : 60n;
        const since = c.resolvedAt ?? (c.component.endsWith(':resolution') ? undefined : c.createdAt);
        if (since && t0 - since.microsSinceUnixEpoch > keepDays * day) ctx.db.calibrationSample.id.delete(c.id);
      }
      for (const u of [...ctx.db.llmUsage.iter()]) {
        if (t0 - u.hour.microsSinceUnixEpoch > 30n * day) ctx.db.llmUsage.key.delete(u.key);
      }
      for (const l of [...ctx.db.sessionLease.iter()]) {
        if (t0 - l.expiresAt.microsSinceUnixEpoch > day) ctx.db.sessionLease.sessionId.delete(l.sessionId);
      }
      for (const q of [...ctx.db.shadowQuote.iter()]) {
        // A quote that never filled has nothing left to say once its rewards are
        // in shadow_quote_day; fills are the evidence and stay for a quarter.
        // A held bid is judged on its fill rate and at resolution, months later, so
        // the 'premium…' policies keep every quote.
        const keepDays = q.policy.startsWith('premium') ? 400n : q.filledShares > 0 || q.status === 'open' ? 90n : 1n;
        if (t0 - q.placedAt.microsSinceUnixEpoch > keepDays * day) ctx.db.shadowQuote.ref.delete(q.ref);
      }
      for (const b of [...ctx.db.pathBand.iter()]) {
        // as long as the price bars it is scored against
        if (t0 - b.createdAt.microsSinceUnixEpoch > 14n * day) ctx.db.pathBand.key.delete(b.key);
      }
      for (const c of [...ctx.db.catalyst.iter()]) {
        if (t0 - c.startsAt.microsSinceUnixEpoch > 7n * day) ctx.db.catalyst.key.delete(c.key);
      }
    }
  }
);

// ─────────────────────────────── operators ───────────────────────────────

// The publisher is the first admin (see init). Nobody can claim or ask for a
// role here: a request would let any stranger write to the database.
export const grantOperator = spacetimedb.reducer(
  { identity: t.identity(), role: t.string() },
  (ctx, { identity, role }) => {
    requireAdmin(ctx);
    if (!ROLES.includes(role)) throw new SenderError(`role must be ${ROLES.join('|')}`);
    if (role !== 'admin') requireAnotherAdmin(ctx, identity);
    setRole(ctx, identity, role);
    logActivity(ctx, 0n, 'warn', 'operator', `${role}: ${shortId(identity)} by ${shortId(ctx.sender)}`);
  }
);

export const revokeOperator = spacetimedb.reducer({ identity: t.identity() }, (ctx, { identity }) => {
  requireAdmin(ctx);
  if (!ctx.db.operator.identity.find(identity)) throw new SenderError('that identity has no role');
  requireAnotherAdmin(ctx, identity);
  ctx.db.operator.identity.delete(identity);
  syncAccess(ctx, identity);
  logActivity(ctx, 0n, 'warn', 'operator', `revoked: ${shortId(identity)} by ${shortId(ctx.sender)}`);
});

// 'halt_all' = 'true' stops every order everywhere (engine and UI kill switch).
// Releasing it takes a human. The engine is let through because its control API
// releases for a caller with the admin token (connectors/control.ts); it never
// does so by itself.
export const setFlag = spacetimedb.reducer({ key: t.string(), value: t.string() }, (ctx, { key, value }) => {
  requireEngine(ctx);
  const row = ctx.db.globalFlag.key.find(key);
  if (row) ctx.db.globalFlag.key.update({ ...row, value, updatedAt: ctx.timestamp });
  else ctx.db.globalFlag.insert({ key, value, updatedAt: ctx.timestamp });
  logActivity(ctx, 0n, 'warn', 'flag', `${key} = ${value} by ${operatorRole(ctx)} ${shortId(ctx.sender)}`);
});

// ──────────────────────────────── sessions ────────────────────────────────

export const createSession = spacetimedb.reducer(
  {
    name: t.string(),
    mode: t.string(),
    bankrollUsd: t.f64(),
    risk: RiskConfig,
    // absent: no caps on a new session, no change on an existing one; []: remove them all
    strategyCaps: t.option(t.array(StrategyCap)),
    intel: IntelConfig,
    thesis: t.string(),
    markets: t.array(SessionMarketInput),
    files: t.array(SeedFileInput),
  },
  (ctx, args) => {
    requireRole(ctx);
    const name = args.name.trim().slice(0, 120);
    if (!name) throw new SenderError('name required');
    if (!(args.bankrollUsd > 0) || args.bankrollUsd > 10_000_000) throw new SenderError('bankroll out of range');
    const mode = args.mode === 'live' ? 'live' : 'paper';
    const row = ctx.db.session.insert({
      id: 0n,
      owner: ctx.sender,
      name,
      slug: slugify(name),
      status: mode === 'live' ? 'pending_approval' : 'running',
      statusReason: mode === 'live' ? 'live trading requires admin approval' : '',
      mode,
      liveApproved: false,
      bankrollUsd: args.bankrollUsd,
      cashUsd: args.bankrollUsd,
      equityUsd: args.bankrollUsd,
      peakEquityUsd: args.bankrollUsd,
      dayStartEquityUsd: args.bankrollUsd,
      dayKey: utcDay(ctx),
      realizedPnlUsd: 0,
      feesPaidUsd: 0,
      exposureUsd: 0,
      risk: sanitizeRisk(args.risk),
      intel: sanitizeIntel(args.intel),
      thesis: args.thesis.slice(0, 20_000),
      createdAt: ctx.timestamp,
      updatedAt: ctx.timestamp,
      strategyCaps: sanitizeCaps(args.strategyCaps ?? []),
    });
    syncAccessForNewSessions(ctx, [ctx.sender]);
    for (const m of args.markets) addSessionMarketRow(ctx, row.id, m);
    for (const f of args.files) upsertSeedFileRow(ctx, row.id, f.path, f.kind, f.content, 'user');
    logActivity(ctx, row.id, 'info', 'session', `session "${name}" created (${mode}, $${args.bankrollUsd})`);
  }
);

export const updateSessionConfig = spacetimedb.reducer(
  {
    sessionId: t.u64(),
    name: t.string(),
    bankrollUsd: t.f64(),
    risk: RiskConfig,
    strategyCaps: t.option(t.array(StrategyCap)),
    intel: IntelConfig,
    thesis: t.string(),
  },
  (ctx, args) => {
    const s = requireOwner(ctx, args.sessionId);
    if (!(args.bankrollUsd > 0)) throw new SenderError('bankroll must be positive');
    // Changing the bankroll is a deposit/withdrawal against cash.
    const delta = args.bankrollUsd - s.bankrollUsd;
    ctx.db.session.id.update({
      ...s,
      name: args.name.trim().slice(0, 120) || s.name,
      bankrollUsd: args.bankrollUsd,
      cashUsd: s.cashUsd + delta,
      equityUsd: s.equityUsd + delta,
      peakEquityUsd: s.peakEquityUsd + delta,
      dayStartEquityUsd: s.dayStartEquityUsd + delta,
      risk: sanitizeRisk(args.risk),
      intel: sanitizeIntel(args.intel),
      thesis: args.thesis.slice(0, 20_000),
      updatedAt: ctx.timestamp,
      // a client that does not know about caps must not lift them by saving a form
      strategyCaps: args.strategyCaps ? sanitizeCaps(args.strategyCaps) : s.strategyCaps,
    });
  }
);

export const setSessionStatus = spacetimedb.reducer(
  { sessionId: t.u64(), status: t.string(), reason: t.string() },
  (ctx, { sessionId, status, reason }) => {
    const s = requireOwnerOrEngine(ctx, sessionId);
    if (!SESSION_STATUSES.includes(status)) throw new SenderError(`bad status ${status}`);
    if (status === 'running' && s.mode === 'live' && !s.liveApproved) {
      throw new SenderError('live session not approved by an admin');
    }
    if (status === 'archived') {
      const open = [...ctx.db.position.sessionId.filter(sessionId)].some(p => !p.closed);
      if (open) throw new SenderError('close positions before archiving');
    }
    ctx.db.session.id.update({ ...s, status, statusReason: reason.slice(0, 500), updatedAt: ctx.timestamp });
    logActivity(ctx, sessionId, status === 'killed' ? 'error' : 'info', 'status', `${status}${reason ? `: ${reason}` : ''}`);
  }
);

export const setSessionMode = spacetimedb.reducer(
  { sessionId: t.u64(), mode: t.string() },
  (ctx, { sessionId, mode }) => {
    const s = requireOwner(ctx, sessionId);
    if (mode !== 'paper' && mode !== 'live') throw new SenderError('mode must be paper|live');
    const open = [...ctx.db.position.sessionId.filter(sessionId)].some(p => !p.closed);
    if (open) throw new SenderError('close positions before switching mode');
    // A mode switch starts a fresh ledger: simulated cash and PnL must never
    // become a live balance, and live results must not dress up a paper record.
    ctx.db.session.id.update({
      ...s,
      mode,
      cashUsd: s.bankrollUsd,
      equityUsd: s.bankrollUsd,
      peakEquityUsd: s.bankrollUsd,
      dayStartEquityUsd: s.bankrollUsd,
      dayKey: utcDay(ctx),
      realizedPnlUsd: 0,
      feesPaidUsd: 0,
      exposureUsd: 0,
      liveApproved: false,
      status: mode === 'live' ? 'pending_approval' : s.status === 'pending_approval' ? 'running' : s.status,
      statusReason: mode === 'live' ? 'live trading requires admin approval' : '',
      updatedAt: ctx.timestamp,
    });
  }
);

export const approveLive = spacetimedb.reducer(
  { sessionId: t.u64(), approve: t.bool() },
  (ctx, { sessionId, approve }) => {
    requireAdmin(ctx);
    const s = requireSession(ctx, sessionId);
    if (s.mode !== 'live') throw new SenderError('session is not in live mode');
    ctx.db.session.id.update({
      ...s,
      liveApproved: approve,
      status: approve ? 'running' : 'paused',
      statusReason: approve ? '' : 'live trading rejected by admin',
      updatedAt: ctx.timestamp,
    });
    logActivity(ctx, sessionId, 'warn', 'live', approve ? 'LIVE trading approved' : 'live trading rejected');
  }
);

/**
 * Takes the session's lease if it is free, expired or already ours (which
 * renews it). Losing is not an error: the caller reads the row afterwards and
 * goes ahead only if `holder` is its own.
 */
export const acquireSessionLease = spacetimedb.reducer(
  { sessionId: t.u64(), holder: t.string(), ttlMs: t.u32() },
  (ctx, { sessionId, holder, ttlMs }) => {
    requireEngine(ctx);
    if (!holder) throw new SenderError('holder required');
    requireSession(ctx, sessionId);
    const t0 = now(ctx);
    const row = { sessionId, holder, expiresAt: ts(t0 + BigInt(Math.round(clamp(ttlMs, 1_000, 300_000))) * 1000n) };
    const held = ctx.db.sessionLease.sessionId.find(sessionId);
    if (!held) ctx.db.sessionLease.insert(row);
    else if (held.holder === holder || held.expiresAt.microsSinceUnixEpoch <= t0) ctx.db.sessionLease.sessionId.update(row);
  }
);

export const releaseSessionLease = spacetimedb.reducer(
  { sessionId: t.u64(), holder: t.string() },
  (ctx, { sessionId, holder }) => {
    requireEngine(ctx);
    // a worker whose lease ran out must not release the next holder's
    if (ctx.db.sessionLease.sessionId.find(sessionId)?.holder === holder) ctx.db.sessionLease.sessionId.delete(sessionId);
  }
);

export const addSessionMarket = spacetimedb.reducer(
  { sessionId: t.u64(), market: SessionMarketInput },
  (ctx, { sessionId, market }) => {
    requireOwnerOrEngine(ctx, sessionId);
    addSessionMarketRow(ctx, sessionId, market);
  }
);

export const removeSessionMarket = spacetimedb.reducer({ id: t.u64() }, (ctx, { id }) => {
  requireRole(ctx);
  const row = ctx.db.sessionMarket.id.find(id);
  if (!row) return;
  requireOwnerOrEngine(ctx, row.sessionId);
  ctx.db.sessionMarket.id.delete(id);
});

export const upsertSeedFile = spacetimedb.reducer(
  { sessionId: t.u64(), file: SeedFileInput },
  (ctx, { sessionId, file }) => {
    const s = requireOwnerOrEngine(ctx, sessionId);
    const by = s.owner.equals(ctx.sender) ? 'user' : 'engine';
    // raw/ is the immutable evidence layer: the engine never rewrites it.
    if (by === 'engine' && file.kind === 'raw') throw new SenderError('engine may not modify raw/ sources');
    upsertSeedFileRow(ctx, sessionId, file.path, file.kind, file.content, by);
  }
);

export const deleteSeedFile = spacetimedb.reducer({ id: t.u64() }, (ctx, { id }) => {
  requireRole(ctx);
  const f = ctx.db.seedFile.id.find(id);
  if (!f) return;
  requireOwner(ctx, f.sessionId);
  ctx.db.seedFile.id.delete(id);
});

/** Marks open positions and derives exposure/equity/peak in one transaction. */
export const markToMarket = spacetimedb.reducer({ items: t.array(SessionMarkInput) }, (ctx, { items }) => {
  requireEngine(ctx);
  for (const it of items) {
    const s = ctx.db.session.id.find(it.sessionId);
    if (!s) continue;
    const marks = new Map<bigint, number>();
    for (const m of it.marks) if (Number.isFinite(m.markPrice)) marks.set(m.positionId, clamp(m.markPrice, 0, 1));
    let exposure = 0;
    for (const p of [...ctx.db.position.sessionId.filter(s.id)]) {
      if (p.closed) continue;
      const mark = marks.get(p.id);
      if (mark !== undefined) {
        ctx.db.position.id.update({ ...p, markPrice: mark, unrealizedPnlUsd: p.shares * (mark - p.avgPrice), updatedAt: ctx.timestamp });
      }
      exposure += p.shares * (mark ?? p.markPrice);
    }
    const equity = s.cashUsd + exposure;
    // The day rolls here, off the transaction clock, so the daily-loss baseline
    // survives restarts and is the same for every worker.
    const day = utcDay(ctx);
    const newDay = day !== s.dayKey;
    // only paper resumes by itself; a live session waits for its operator
    const resume = newDay && s.mode === 'paper' && s.status === 'paused' && s.statusReason.startsWith(DAILY_LOSS_REASON);
    ctx.db.session.id.update({
      ...s,
      equityUsd: equity,
      exposureUsd: exposure,
      peakEquityUsd: Math.max(s.peakEquityUsd, equity),
      dayStartEquityUsd: newDay ? equity : s.dayStartEquityUsd,
      dayKey: day,
      status: resume ? 'running' : s.status,
      statusReason: resume ? '' : s.statusReason,
      updatedAt: ctx.timestamp,
    });
    if (resume) logActivity(ctx, s.id, 'info', 'status', 'running: new trading day, daily-loss pause lifted');
  }
});

export const recordEquity = spacetimedb.reducer({ points: t.array(EquityPointInput) }, (ctx, { points }) => {
  requireEngine(ctx);
  for (const p of points) {
    ctx.db.equityPoint.insert({ id: 0n, ts: ctx.timestamp, ...p });
  }
});

// ───────────────────────────── markets & news ─────────────────────────────

export const upsertMarkets = spacetimedb.reducer({ markets: t.array(MarketInput) }, (ctx, { markets }) => {
  requireEngine(ctx);
  for (const m of markets) {
    const existing = ctx.db.market.conditionId.find(m.conditionId);
    if (existing) {
      // a refresh by id carries no event tags: keep the category already known
      ctx.db.market.conditionId.update({ ...existing, ...m, category: m.category || existing.category, updatedAt: ctx.timestamp });
    } else {
      ctx.db.market.insert({ ...m, resolved: false, outcomeYes: undefined, updatedAt: ctx.timestamp });
    }
  }
});

export const setMarketResolution = spacetimedb.reducer(
  { conditionId: t.string(), outcomeYes: t.f64() },
  (ctx, { conditionId, outcomeYes }) => {
    requireEngine(ctx);
    const m = ctx.db.market.conditionId.find(conditionId);
    if (!m || m.resolved) return;
    ctx.db.market.conditionId.update({
      ...m,
      resolved: true,
      closed: true,
      active: false,
      outcomeYes: clamp(outcomeYes, 0, 1),
      updatedAt: ctx.timestamp,
    });
    logActivity(ctx, 0n, 'info', 'resolution', `${m.question} → ${outcomeYes >= 0.5 ? 'YES' : 'NO'}`, conditionId);
  }
);

export const insertPriceBars = spacetimedb.reducer({ bars: t.array(PriceBarInput) }, (ctx, { bars }) => {
  requireEngine(ctx);
  for (const b of bars) ctx.db.priceBar.insert({ id: 0n, ...b });
});

export const insertNews = spacetimedb.reducer({ items: t.array(NewsInput) }, (ctx, { items }) => {
  requireEngine(ctx);
  for (const n of items) {
    if (ctx.db.newsItem.hash.find(n.hash)) continue;
    ctx.db.newsItem.insert({
      id: 0n,
      ...n,
      title: n.title.slice(0, 500),
      summary: n.summary.slice(0, 4000),
      ingestedAt: ctx.timestamp,
      status: 'new',
      sentiment: 0,
      novelty: 0,
      eventType: '',
      entities: [],
      marketIds: [],
      triageNote: '',
      eventMs: 0,
      imageUrl: (n.imageUrl ?? '').slice(0, 1000),
    });
  }
});

export const updateNewsTriage = spacetimedb.reducer({ updates: t.array(NewsTriageInput) }, (ctx, { updates }) => {
  requireEngine(ctx);
  for (const u of updates) {
    const n = ctx.db.newsItem.id.find(u.newsId);
    if (!n) continue;
    ctx.db.newsItem.id.update({
      ...n,
      status: u.status,
      urgency: u.urgency,
      sentiment: u.sentiment,
      novelty: u.novelty,
      eventType: u.eventType,
      entities: u.entities.slice(0, 32),
      marketIds: u.marketIds.slice(0, 32),
      triageNote: u.triageNote.slice(0, 1000),
      eventMs: u.eventMs !== undefined && Number.isFinite(u.eventMs) && u.eventMs > 0 ? u.eventMs : n.eventMs,
    });
  }
});

// ───────────────────────────── intelligence artifacts ─────────────────────────────

export const insertSignal = spacetimedb.reducer(
  { signal: SignalInput, forecasts: t.array(AgentForecastInput) },
  (ctx, { signal, forecasts }) => {
    requireEngine(ctx);
    if (ctx.db.signal.ref.find(signal.ref)) return;
    const row = ctx.db.signal.insert({
      id: 0n,
      ...signal,
      rationale: signal.rationale.slice(0, 4000),
      createdAt: ctx.timestamp,
      realizedShort: undefined,
      realizedMid: undefined,
      realizedLong: undefined,
      absError: undefined,
      status: 'open',
      primarySource: signal.primarySource ?? false,
      sourceCount: signal.sourceCount ?? 0,
      evidenceSource: signal.evidenceSource ?? '',
      costUsd: signal.costUsd ?? 0,
    });
    for (const f of forecasts) {
      ctx.db.agentForecast.insert({
        id: 0n,
        signalId: row.id,
        conditionId: signal.conditionId,
        createdAt: ctx.timestamp,
        ...f,
        rationale: f.rationale.slice(0, 1500),
        model: f.model ?? '',
        brier: undefined,
        reactionErr: undefined,
      });
    }
  }
);

export const scoreSignals = spacetimedb.reducer({ scores: t.array(SignalScoreInput) }, (ctx, { scores }) => {
  requireEngine(ctx);
  for (const s of scores) {
    const row = ctx.db.signal.id.find(s.signalId);
    if (!row) continue;
    ctx.db.signal.id.update({
      ...row,
      realizedShort: s.realizedShort ?? row.realizedShort,
      realizedMid: s.realizedMid ?? row.realizedMid,
      realizedLong: s.realizedLong ?? row.realizedLong,
      absError: s.absError ?? row.absError,
      status: s.final ? 'scored' : row.status,
    });
  }
});

export const scoreAgentForecasts = spacetimedb.reducer(
  { scores: t.array(AgentForecastScoreInput) },
  (ctx, { scores }) => {
    requireEngine(ctx);
    for (const s of scores) {
      const row = ctx.db.agentForecast.id.find(s.forecastId);
      if (!row) continue;
      ctx.db.agentForecast.id.update({
        ...row,
        brier: s.brier ?? row.brier,
        reactionErr: s.reactionErr ?? row.reactionErr,
      });
    }
  }
);

export const insertPathForecast = spacetimedb.reducer({ forecast: PathForecastInput }, (ctx, { forecast }) => {
  requireEngine(ctx);
  ctx.db.pathForecast.insert({ id: 0n, ...forecast, createdAt: ctx.timestamp });
  // keep the 12 most recent per market
  const rows = [...ctx.db.pathForecast.conditionId.filter(forecast.conditionId)].sort((a, b) =>
    a.createdAt.microsSinceUnixEpoch < b.createdAt.microsSinceUnixEpoch ? 1 : -1
  );
  for (const old of rows.slice(12)) ctx.db.pathForecast.id.delete(old.id);
});

// ───────────────────────────── trading records ─────────────────────────────

export const recordDecision = spacetimedb.reducer({ decision: DecisionInput }, (ctx, { decision }) => {
  requireEngine(ctx);
  if (ctx.db.decision.ref.find(decision.ref)) return;
  const status = decision.status ?? '';
  if (status && !DECISION_STATUSES.includes(status)) throw new SenderError(`bad decision status ${status}`);
  if (status && (status === 'approved') !== (decision.verdict === 'approved')) throw new SenderError(`status ${status} contradicts verdict ${decision.verdict}`);
  ctx.db.decision.insert({
    id: 0n,
    ...decision,
    reasons: decision.reasons.slice(0, 24).map(r => r.slice(0, 300)),
    createdAt: ctx.timestamp,
    status,
    codes: (decision.codes ?? []).slice(0, 24),
    bestBid: decision.bestBid ?? 0,
    bestAsk: decision.bestAsk ?? 0,
    bookAgeMs: decision.bookAgeMs ?? -1,
    newsAgeMin: decision.newsAgeMin ?? 0,
    attempt: decision.attempt ?? 0,
    confirmedBy: decision.confirmedBy ?? [],
    origin: decision.origin ?? '',
    targetPrice: decision.targetPrice ?? 0,
    stopPrice: decision.stopPrice ?? 0,
    timeStopMicros: decision.timeStopMicros ?? 0n,
  });
});

export const upsertOrders = spacetimedb.reducer({ orders: t.array(OrderInput) }, (ctx, { orders }) => {
  requireEngine(ctx);
  for (const o of orders) {
    const existing = ctx.db.tradeOrder.ref.find(o.ref);
    const journal = { refPrice: o.refPrice ?? existing?.refPrice ?? 0, exitReason: o.exitReason ?? existing?.exitReason ?? '', origin: o.origin ?? existing?.origin ?? '' };
    if (existing) {
      ctx.db.tradeOrder.id.update({ ...existing, ...o, ...journal, id: existing.id, createdAt: existing.createdAt, updatedAt: ctx.timestamp });
    } else {
      ctx.db.tradeOrder.insert({ id: 0n, ...o, ...journal, createdAt: ctx.timestamp, updatedAt: ctx.timestamp });
    }
  }
});

function openPositionRow(ctx: Ctx, sessionId: bigint, conditionId: string, outcome: string) {
  for (const row of ctx.db.position.sessionId.filter(sessionId)) {
    if (!row.closed && row.conditionId === conditionId && row.outcome === outcome) return row;
  }
  return undefined;
}

/**
 * Books one fill against the open position and the session's cash in a single
 * transaction, so concurrent workers can never lose each other's updates.
 * Returns false when there was nothing to sell and nothing was booked.
 */
function applyFill(ctx: Ctx, f: Infer<typeof FillInput>): boolean {
  if (f.side !== 'BUY' && f.side !== 'SELL') throw new SenderError(`bad side ${f.side}`);
  if (!(f.shares > 0) || !(f.price >= 0 && f.price <= 1) || !(f.fee >= 0)) throw new SenderError('bad fill');
  const s = requireSession(ctx, f.sessionId);
  const pos = openPositionRow(ctx, f.sessionId, f.conditionId, f.outcome);
  let cash = s.cashUsd;
  let realized = s.realizedPnlUsd;
  if (f.side === 'BUY') {
    const spend = f.shares * f.price + f.fee;
    // The engine sizes against a cache that can be stale; cash is checked where it is true.
    if (spend > cash + 1e-6) throw new SenderError(`insufficient cash: need ${spend.toFixed(2)}, have ${cash.toFixed(2)}`);
    const shares = (pos?.shares ?? 0) + f.shares;
    const avgPrice = ((pos ? pos.shares * pos.avgPrice : 0) + f.shares * f.price) / shares;
    const costUsd = (pos?.costUsd ?? 0) + spend;
    cash -= spend;
    const plan = { strategy: f.strategy || 'value', targetPrice: f.targetPrice, stopPrice: f.stopPrice, timeStopMicros: f.timeStopMicros };
    if (pos) {
      // An add keeps the plan the position was opened with: a second strategy
      // must not silently replace the first one's stop and target.
      ctx.db.position.id.update({
        ...pos,
        shares,
        avgPrice,
        costUsd,
        markPrice: f.price,
        unrealizedPnlUsd: shares * (f.price - avgPrice),
        // a position both paths paid for is evidence about neither
        origin: f.origin === undefined || f.origin === pos.origin ? pos.origin : 'mixed',
        updatedAt: ctx.timestamp,
      });
    } else {
      ctx.db.position.insert({
        id: 0n,
        sessionId: f.sessionId,
        conditionId: f.conditionId,
        outcome: f.outcome,
        shares,
        avgPrice,
        costUsd,
        markPrice: f.price,
        unrealizedPnlUsd: 0,
        realizedPnlUsd: 0,
        closed: false,
        mode: s.mode,
        ...plan,
        openedAt: ctx.timestamp,
        updatedAt: ctx.timestamp,
        eventId: ctx.db.market.conditionId.find(f.conditionId)?.eventId ?? '',
        origin: f.origin ?? '',
      });
    }
  } else {
    if (!pos) return false;
    const sold = Math.min(pos.shares, f.shares);
    const proceeds = sold * f.price - f.fee;
    // costUsd carries the entry fees, so realized PnL is net of fees on both sides.
    const basis = pos.shares > 0 ? (pos.costUsd * sold) / pos.shares : 0;
    const pnl = proceeds - basis;
    const left = pos.shares - sold;
    const closed = left <= 1e-6;
    cash += proceeds;
    realized += pnl;
    ctx.db.position.id.update({
      ...pos,
      shares: closed ? 0 : left,
      costUsd: closed ? 0 : pos.costUsd - basis,
      markPrice: f.price,
      unrealizedPnlUsd: closed ? 0 : left * (f.price - pos.avgPrice),
      realizedPnlUsd: pos.realizedPnlUsd + pnl,
      closed,
      updatedAt: ctx.timestamp,
    });
  }
  let exposure = 0;
  for (const p of ctx.db.position.sessionId.filter(s.id)) if (!p.closed) exposure += p.shares * p.markPrice;
  const equity = cash + exposure;
  ctx.db.session.id.update({
    ...s,
    cashUsd: cash,
    realizedPnlUsd: realized,
    feesPaidUsd: s.feesPaidUsd + f.fee,
    exposureUsd: exposure,
    equityUsd: equity,
    peakEquityUsd: Math.max(s.peakEquityUsd, equity),
    updatedAt: ctx.timestamp,
  });
  return true;
}

export const bookFill = spacetimedb.reducer({ fill: FillInput }, (ctx, { fill }) => {
  requireEngine(ctx);
  applyFill(ctx, fill);
});

/**
 * Books a fill the live venue reported, exactly once: the key, the money and the
 * order's totals change in one transaction, and a key that is already there
 * changes nothing. A refusal leaves no key behind, so the fill can still be
 * booked once its cause is fixed. The order's status is the reconciler's to set:
 * only the venue knows whether more fills will come.
 */
export const bookVenueFill = spacetimedb.reducer(
  { key: t.string(), orderRef: t.string(), tradeId: t.string(), fill: FillInput },
  (ctx, { key, orderRef, tradeId, fill: f }) => {
    requireEngine(ctx);
    if (ctx.db.venueFill.key.find(key)) return;
    const o = ctx.db.tradeOrder.ref.find(orderRef);
    if (!o) throw new SenderError(`unknown order ${orderRef}`);
    // Two spellings of one fill's key would book it twice.
    if (!tradeId || !o.externalId || key !== `${tradeId}:${o.externalId}`) throw new SenderError(`fill key ${key} does not name trade ${tradeId} and order ${orderRef}`);
    if (f.sessionId !== o.sessionId || f.conditionId !== o.conditionId || f.outcome !== o.outcome || f.side !== o.side) {
      throw new SenderError(`fill does not belong to order ${orderRef}`);
    }
    // A session can leave live mode while an order is still at the venue; its
    // fill must not enter the paper record.
    if (o.mode !== 'live' || requireSession(ctx, o.sessionId).mode !== 'live') throw new SenderError('venue fills are booked in live mode only');
    // bookFill ignores a sale of nothing. Here the venue did sell something, so
    // writing the key would hide proceeds that were never booked.
    if (!applyFill(ctx, { ...f, origin: o.origin || undefined })) throw new SenderError(`no open position to sell for order ${orderRef}`);
    ctx.db.venueFill.insert({ key, sessionId: o.sessionId, orderRef, tradeId, shares: f.shares, price: f.price, fee: f.fee, bookedAt: ctx.timestamp });
    const filledSize = o.filledSize + f.shares;
    ctx.db.tradeOrder.id.update({
      ...o,
      filledSize,
      avgFillPrice: (o.filledSize * o.avgFillPrice + f.shares * f.price) / filledSize,
      feeUsd: o.feeUsd + f.fee,
      updatedAt: ctx.timestamp,
    });
  }
);

// ───────────────────────────── agents & evolution ─────────────────────────────

export const upsertAgents = spacetimedb.reducer({ agents: t.array(AgentInput) }, (ctx, { agents }) => {
  requireEngine(ctx);
  for (const a of agents) {
    const fields = {
      ...a,
      instructions: a.instructions.slice(0, 12_000),
      persona: a.persona.slice(0, 2000),
      lineageNote: a.lineageNote.slice(0, 2000),
      temperature: clamp(a.temperature, 0, 2),
      weight: Math.max(0, a.weight),
    };
    const existing = a.id === 0n ? undefined : ctx.db.agent.id.find(a.id);
    if (existing) {
      ctx.db.agent.id.update({ ...existing, ...fields, id: existing.id, createdAt: existing.createdAt, updatedAt: ctx.timestamp });
    } else {
      ctx.db.agent.insert({ ...fields, id: 0n, createdAt: ctx.timestamp, updatedAt: ctx.timestamp });
    }
  }
});

export const recordTrial = spacetimedb.reducer({ trial: TrialInput }, (ctx, { trial }) => {
  requireEngine(ctx);
  ctx.db.evolutionTrial.insert({ id: 0n, ...trial, mutation: trial.mutation.slice(0, 4000), createdAt: ctx.timestamp });
  logActivity(
    ctx,
    0n,
    trial.decision === 'kept' ? 'info' : 'debug',
    'evolution',
    `gen ${trial.generation}: ${trial.subject} ${trial.decision} (${trial.metric} ${trial.baselineScore.toFixed(4)} → ${trial.candidateScore.toFixed(4)})`
  );
});

// ─────────────────────────────── graph memory ───────────────────────────────

export const upsertMemNodes = spacetimedb.reducer({ nodes: t.array(MemNodeInput) }, (ctx, { nodes }) => {
  requireEngine(ctx);
  for (const n of nodes) {
    const existing = ctx.db.memNode.key.find(n.key);
    if (existing) {
      const aliases = [...new Set([...existing.aliases, ...n.aliases])].slice(0, 32);
      // Never silently downgrade canonical knowledge back to draft.
      const status =
        existing.status === 'canonical' && n.status === 'draft' ? 'canonical' : n.status || existing.status;
      ctx.db.memNode.id.update({
        ...existing,
        label: n.label || existing.label,
        aliases,
        summary: n.summary ? n.summary.slice(0, 4000) : existing.summary,
        status,
        salience: Math.max(0, existing.salience + n.salienceDelta),
        mentionCount: existing.mentionCount + 1,
        helpful: existing.helpful + n.helpfulDelta,
        harmful: existing.harmful + n.harmfulDelta,
        embedding: n.embedding.length > 0 ? n.embedding : existing.embedding,
        updatedAt: ctx.timestamp,
      });
    } else {
      ctx.db.memNode.insert({
        id: 0n,
        key: n.key,
        kind: n.kind,
        label: n.label,
        aliases: n.aliases.slice(0, 32),
        summary: n.summary.slice(0, 4000),
        sessionId: n.sessionId,
        status: n.status || 'draft',
        salience: Math.max(0, n.salienceDelta),
        mentionCount: 1,
        helpful: n.helpfulDelta,
        harmful: n.harmfulDelta,
        embedding: n.embedding,
        createdAt: ctx.timestamp,
        updatedAt: ctx.timestamp,
      });
    }
  }
});

export const upsertMemEdges = spacetimedb.reducer({ edges: t.array(MemEdgeInput) }, (ctx, { edges }) => {
  requireEngine(ctx);
  for (const e of edges) {
    const src = ctx.db.memNode.key.find(e.srcKey);
    const dst = ctx.db.memNode.key.find(e.dstKey);
    if (!src || !dst) continue; // provenance rule: no edge without both endpoints
    const existing = ctx.db.memEdge.key.find(e.key);
    if (existing) {
      ctx.db.memEdge.id.update({
        ...existing,
        weight: e.weight,
        value: e.value,
        lagMin: e.lagMin,
        evidence: e.evidence ? e.evidence.slice(0, 1000) : existing.evidence,
        status: existing.status === 'canonical' && e.status === 'draft' ? 'canonical' : e.status || existing.status,
      });
    } else {
      ctx.db.memEdge.insert({
        id: 0n,
        key: e.key,
        src: src.id,
        dst: dst.id,
        rel: e.rel,
        weight: e.weight,
        value: e.value,
        lagMin: e.lagMin,
        evidence: e.evidence.slice(0, 1000),
        sessionId: e.sessionId,
        status: e.status || 'draft',
        createdAt: ctx.timestamp,
        validFrom: ctx.timestamp,
        invalidatedAt: undefined,
      });
    }
  }
});

export const invalidateMemEdges = spacetimedb.reducer({ keys: t.array(t.string()) }, (ctx, { keys }) => {
  requireEngine(ctx);
  for (const key of keys) {
    const e = ctx.db.memEdge.key.find(key);
    if (e && !e.invalidatedAt) ctx.db.memEdge.id.update({ ...e, invalidatedAt: ctx.timestamp });
  }
});

// Entity resolution is reversible: the merged node stays, marked 'merged',
// linked to its canonical twin by a 'merged_into' edge. Unmerge restores it.
export const mergeMemNodes = spacetimedb.reducer(
  { fromKey: t.string(), intoKey: t.string(), evidence: t.string() },
  (ctx, { fromKey, intoKey, evidence }) => {
    requireEngine(ctx);
    const from = ctx.db.memNode.key.find(fromKey);
    const into = ctx.db.memNode.key.find(intoKey);
    if (!from || !into || from.id === into.id) return;
    ctx.db.memNode.id.update({ ...from, status: 'merged', updatedAt: ctx.timestamp });
    ctx.db.memNode.id.update({
      ...into,
      aliases: [...new Set([...into.aliases, from.label, ...from.aliases])].slice(0, 32),
      salience: into.salience + from.salience,
      updatedAt: ctx.timestamp,
    });
    const key = `${fromKey}|merged_into|${intoKey}`;
    const existing = ctx.db.memEdge.key.find(key);
    if (existing) ctx.db.memEdge.id.update({ ...existing, invalidatedAt: undefined, evidence });
    else
      ctx.db.memEdge.insert({
        id: 0n,
        key,
        src: from.id,
        dst: into.id,
        rel: 'merged_into',
        weight: 1,
        value: 0,
        lagMin: 0,
        evidence,
        sessionId: 0n,
        status: 'canonical',
        createdAt: ctx.timestamp,
        validFrom: ctx.timestamp,
        invalidatedAt: undefined,
      });
  }
);

export const unmergeMemNode = spacetimedb.reducer({ key: t.string() }, (ctx, { key }) => {
  requireEngine(ctx);
  const node = ctx.db.memNode.key.find(key);
  if (!node || node.status !== 'merged') return;
  ctx.db.memNode.id.update({ ...node, status: 'canonical', updatedAt: ctx.timestamp });
  for (const e of [...ctx.db.memEdge.src.filter(node.id)]) {
    if (e.rel === 'merged_into' && !e.invalidatedAt) ctx.db.memEdge.id.update({ ...e, invalidatedAt: ctx.timestamp });
  }
});

// ───────────────────────────── the synaptic ledger ─────────────────────────────

export const enqueueTasks = spacetimedb.reducer({ tasks: t.array(TaskInput) }, (ctx, { tasks }) => {
  requireEngine(ctx);
  for (const task of tasks) enqueueTask(ctx, task);
});

// Reducers return nothing: after this commits, the worker finds its claimed
// rows in the subscription cache (status 'running', leaseOwner = workerId).
export const claimTasks = spacetimedb.reducer(
  { workerId: t.string(), kinds: t.array(t.string()), max: t.u32(), leaseSec: t.u32() },
  (ctx, { workerId, kinds, max, leaseSec }) => {
    requireEngine(ctx);
    const t0 = now(ctx);
    const runnable = [...ctx.db.agentTask.status.filter('pending')]
      .filter(task => task.notBefore.microsSinceUnixEpoch <= t0)
      .filter(task => kinds.length === 0 || kinds.includes(task.kind))
      .sort((a, b) =>
        b.priority !== a.priority
          ? b.priority - a.priority
          : a.createdAt.microsSinceUnixEpoch < b.createdAt.microsSinceUnixEpoch
            ? -1
            : 1
      )
      .slice(0, Math.min(max, 64));
    const until = ts(t0 + BigInt(Math.max(5, leaseSec)) * MICROS_PER_SEC);
    for (const task of runnable) {
      ctx.db.agentTask.id.update({
        ...task,
        status: 'running',
        leaseOwner: workerId,
        leaseUntil: until,
        attempts: task.attempts + 1,
        updatedAt: ctx.timestamp,
      });
    }
  }
);

export const extendLeases = spacetimedb.reducer(
  { workerId: t.string(), ids: t.array(t.u64()), leaseSec: t.u32() },
  (ctx, { workerId, ids, leaseSec }) => {
    requireEngine(ctx);
    const until = ts(now(ctx) + BigInt(Math.max(5, leaseSec)) * MICROS_PER_SEC);
    for (const id of ids) {
      const task = ctx.db.agentTask.id.find(id);
      if (task && task.status === 'running' && task.leaseOwner === workerId) {
        ctx.db.agentTask.id.update({ ...task, leaseUntil: until, updatedAt: ctx.timestamp });
      }
    }
  }
);

export const completeTask = spacetimedb.reducer(
  {
    id: t.u64(),
    workerId: t.string(),
    result: t.string(),
    usage: TaskUsageInput,
    followups: t.array(TaskInput),
  },
  (ctx, { id, workerId, result, usage, followups }) => {
    requireEngine(ctx);
    const task = ctx.db.agentTask.id.find(id);
    // A worker that lost its lease must not overwrite the new owner's run.
    if (!task || task.status !== 'running' || task.leaseOwner !== workerId) return;
    ctx.db.agentTask.id.update({
      ...task,
      status: 'done',
      result: result.slice(0, 16_000),
      error: '',
      model: usage.model,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      cachedTokens: usage.cachedTokens,
      costUsd: usage.costUsd,
      updatedAt: ctx.timestamp,
    });
    releaseDependents(ctx, id);
    for (const f of followups) enqueueTask(ctx, f);
  }
);

export const failTask = spacetimedb.reducer(
  { id: t.u64(), workerId: t.string(), error: t.string(), retryInSec: t.u32() },
  (ctx, { id, workerId, error, retryInSec }) => {
    requireEngine(ctx);
    const task = ctx.db.agentTask.id.find(id);
    if (!task || task.status !== 'running' || task.leaseOwner !== workerId) return;
    const retry = task.attempts < task.maxAttempts;
    ctx.db.agentTask.id.update({
      ...task,
      status: retry ? 'pending' : 'failed',
      error: error.slice(0, 2000),
      leaseOwner: '',
      notBefore: ts(now(ctx) + BigInt(retryInSec) * MICROS_PER_SEC),
      updatedAt: ctx.timestamp,
    });
    if (!retry) cancelDependents(ctx, id);
  }
);

export const cancelTasks = spacetimedb.reducer({ ids: t.array(t.u64()) }, (ctx, { ids }) => {
  requireEngine(ctx);
  for (const id of ids) {
    const task = ctx.db.agentTask.id.find(id);
    if (!task || TASK_TERMINAL.includes(task.status)) continue;
    ctx.db.agentTask.id.update({ ...task, status: 'cancelled', leaseOwner: '', updatedAt: ctx.timestamp });
    cancelDependents(ctx, id);
  }
});

// ───────────────────────────── telemetry & calibration ─────────────────────────────

export const heartbeat = spacetimedb.reducer(
  { workerId: t.string(), version: t.string(), status: t.string(), inflight: t.u32(), info: t.string() },
  (ctx, args) => {
    requireEngine(ctx);
    const row = {
      workerId: args.workerId,
      identity: ctx.sender,
      lastSeen: ctx.timestamp,
      version: args.version,
      status: args.status,
      inflight: args.inflight,
      info: args.info.slice(0, 2000),
      sessionId: 0n,
    };
    if (ctx.db.engineHeartbeat.workerId.find(args.workerId)) ctx.db.engineHeartbeat.workerId.update(row);
    else ctx.db.engineHeartbeat.insert(row);
  }
);

export const recordLlmUsage = spacetimedb.reducer({ usages: t.array(LlmUsageInput) }, (ctx, { usages }) => {
  requireEngine(ctx);
  const hour = hourBucket(now(ctx));
  for (const u of usages) {
    const key = `${hour}|${u.model}|${u.route}`;
    const row = ctx.db.llmUsage.key.find(key);
    if (row) {
      ctx.db.llmUsage.key.update({
        ...row,
        calls: row.calls + u.calls,
        tokensIn: row.tokensIn + u.tokensIn,
        tokensOut: row.tokensOut + u.tokensOut,
        cachedTokens: row.cachedTokens + u.cachedTokens,
        thoughtTokens: row.thoughtTokens + u.thoughtTokens,
        costUsd: row.costUsd + u.costUsd,
      });
    } else {
      ctx.db.llmUsage.insert({ key, hour: ts(hour), ...u });
    }
  }
});

export const logActivities = spacetimedb.reducer({ items: t.array(ActivityInput) }, (ctx, { items }) => {
  requireEngine(ctx);
  for (const a of items) logActivity(ctx, a.sessionId, a.level, a.kind, a.message, a.refId);
});

export const addCalibrationSamples = spacetimedb.reducer(
  { samples: t.array(CalibrationSampleInput) },
  (ctx, { samples }) => {
    requireEngine(ctx);
    for (const s of samples) {
      ctx.db.calibrationSample.insert({
        id: 0n,
        ...s,
        prob: clamp(s.prob, 0, 1),
        answer: s.answer.slice(0, 200),
        state: s.state.slice(0, 6000),
        createdAt: ctx.timestamp,
        resolvedAt: s.outcome === undefined ? undefined : ctx.timestamp,
        // refId is '<ref>|<conditionId>' for everything that is about a market
        eventId: ctx.db.market.conditionId.find(s.refId.slice(s.refId.indexOf('|') + 1))?.eventId ?? '',
      });
    }
  }
);

export const resolveCalibrationSamples = spacetimedb.reducer(
  { outcomes: t.array(CalibrationOutcomeInput) },
  (ctx, { outcomes }) => {
    requireEngine(ctx);
    for (const o of outcomes) {
      const s = ctx.db.calibrationSample.id.find(o.sampleId);
      if (!s || s.outcome !== undefined) continue;
      ctx.db.calibrationSample.id.update({ ...s, outcome: clamp(o.outcome, 0, 1), resolvedAt: ctx.timestamp });
    }
  }
);

export const upsertCalibrator = spacetimedb.reducer({ cal: CalibratorInput }, (ctx, { cal }) => {
  requireEngine(ctx);
  const row = { ...cal, updatedAt: ctx.timestamp };
  if (ctx.db.calibrator.component.find(cal.component)) ctx.db.calibrator.component.update(row);
  else ctx.db.calibrator.insert(row);
});

// ───────────────────────────── structural opportunities & equities ─────────────────────────────

/** Replace the scanner's list for each kind present in the batch. */
export const replaceOpportunities = spacetimedb.reducer({ kinds: t.array(t.string()), items: t.array(OpportunityInput) }, (ctx, { kinds, items }) => {
  requireEngine(ctx);
  for (const kind of kinds) for (const row of [...ctx.db.opportunity.kind.filter(kind)]) ctx.db.opportunity.key.delete(row.key);
  for (const o of items.slice(0, 500)) {
    const key = `${o.kind}:${o.conditionId}`;
    if (ctx.db.opportunity.key.find(key)) continue;
    ctx.db.opportunity.insert({
      ...o,
      key,
      title: o.title.slice(0, 300),
      reasons: o.reasons.slice(0, 12).map(r => r.slice(0, 300)),
      detail: o.detail.slice(0, 4000),
      updatedAt: ctx.timestamp,
    });
  }
});

export const upsertEquityLinks = spacetimedb.reducer({ links: t.array(EquityLinkInput) }, (ctx, { links }) => {
  requireEngine(ctx);
  for (const l of links.slice(0, 2000)) {
    const key = `${l.supplier}|${l.customer || l.customerName}|${l.source}`;
    if (ctx.db.equityLink.key.find(key)) continue;
    ctx.db.equityLink.insert({ ...l, key, evidence: l.evidence.slice(0, 1000), createdAt: ctx.timestamp });
  }
});

/** Signals are written once, before the fact; a ref that exists is left alone. */
export const insertEquitySignals = spacetimedb.reducer({ signals: t.array(EquitySignalInput) }, (ctx, { signals }) => {
  requireEngine(ctx);
  for (const s of signals.slice(0, 500)) {
    if (ctx.db.equitySignal.ref.find(s.ref)) continue;
    ctx.db.equitySignal.insert({
      id: 0n,
      ...s,
      reasons: s.reasons.slice(0, 12).map(r => r.slice(0, 300)),
      createdAt: ctx.timestamp,
      entryPrice: undefined,
      realizedReturn: undefined,
      excessReturn: undefined,
      scoredAt: undefined,
    });
  }
});

export const scoreEquitySignals = spacetimedb.reducer({ scores: t.array(EquityScoreInput) }, (ctx, { scores }) => {
  requireEngine(ctx);
  for (const sc of scores) {
    const row = ctx.db.equitySignal.ref.find(sc.ref);
    // scored once: a later price revision must not rewrite the record
    if (!row || row.scoredAt !== undefined) continue;
    if (!Number.isFinite(sc.entryPrice) || !Number.isFinite(sc.realizedReturn)) continue;
    ctx.db.equitySignal.id.update({ ...row, entryPrice: sc.entryPrice, realizedReturn: sc.realizedReturn, excessReturn: sc.excessReturn, scoredAt: ctx.timestamp });
  }
});

/**
 * Creates or advances orders behind equity signals. What was ordered never
 * changes after the first call, fills only grow, and a finished order is final.
 */
export const upsertEquityOrders = spacetimedb.reducer({ orders: t.array(EquityOrderInput) }, (ctx, { orders }) => {
  requireEngine(ctx);
  for (const o of orders) {
    if (!o.ref || !o.signalRef) throw new SenderError('equity order: ref and signalRef required');
    if (o.mode !== 'paper' && o.mode !== 'sim') throw new SenderError(`equity order ${o.ref}: mode must be paper|sim`);
    if (o.side !== 'BUY' && o.side !== 'SELL') throw new SenderError(`equity order ${o.ref}: bad side ${o.side}`);
    if (!EQUITY_ORDER_STATUSES.includes(o.status)) throw new SenderError(`equity order ${o.ref}: bad status ${o.status}`);
    const amounts = [o.qty, o.filledQty, o.filledAvgPrice, o.feeUsd];
    if (!(o.qty > 0) || amounts.some(x => !Number.isFinite(x) || x < 0)) throw new SenderError(`equity order ${o.ref}: bad amounts`);
    const closedAt = EQUITY_ORDER_FINAL.includes(o.status) ? ctx.timestamp : undefined;
    const old = ctx.db.equityOrder.ref.find(o.ref);
    if (!old) {
      ctx.db.equityOrder.insert({ ...o, submittedAt: ctx.timestamp, closedAt, updatedAt: ctx.timestamp, sessionId: 0n });
      continue;
    }
    if (EQUITY_ORDER_FINAL.includes(old.status)) continue;
    // reports can arrive out of order: neither the status nor a fill goes backwards
    const newer = o.filledQty >= old.filledQty;
    const advanced = EQUITY_ORDER_STATUSES.indexOf(o.status) >= EQUITY_ORDER_STATUSES.indexOf(old.status);
    ctx.db.equityOrder.ref.update({
      ...old,
      status: advanced ? o.status : old.status,
      brokerOrderId: o.brokerOrderId || old.brokerOrderId,
      filledQty: newer ? o.filledQty : old.filledQty,
      filledAvgPrice: newer ? o.filledAvgPrice : old.filledAvgPrice,
      feeUsd: newer ? o.feeUsd : old.feeUsd,
      exitReason: o.exitReason || old.exitReason,
      closedAt,
      updatedAt: ctx.timestamp,
    });
  }
});

// ───────────────────────────── evidence: shadow book, backtests, bands, feeds ─────────────────────────────

/** Places hypothetical quotes; a ref that exists is left alone. */
export const insertShadowQuotes = spacetimedb.reducer({ quotes: t.array(ShadowQuoteInput) }, (ctx, { quotes }) => {
  requireEngine(ctx);
  for (const q of quotes) {
    if (!q.ref || !q.policy) throw new SenderError('shadow quote: ref and policy required');
    if (q.side !== 'BUY' && q.side !== 'SELL') throw new SenderError(`shadow quote ${q.ref}: bad side ${q.side}`);
    if (!(q.price > 0 && q.price < 1) || !(q.size > 0) || !(q.queueAhead >= 0)) throw new SenderError(`shadow quote ${q.ref}: bad price, size or queue`);
    if (ctx.db.shadowQuote.ref.find(q.ref)) continue;
    ctx.db.shadowQuote.insert({
      ...q,
      placedAt: ctx.timestamp,
      status: 'open',
      filledShares: 0,
      filledAt: undefined,
      markoutOneMin: undefined,
      markoutFiveMin: undefined,
      markoutThirtyMin: undefined,
      updatedAt: ctx.timestamp,
      eventId: q.eventId ?? ctx.db.market.conditionId.find(q.conditionId)?.eventId ?? '',
      settledPnlUsd: undefined,
    });
  }
});

/** Values filled BUY quotes at the market's payout, once. */
export const settleShadowQuotes = spacetimedb.reducer({ settlements: t.array(ShadowSettlementInput) }, (ctx, { settlements }) => {
  requireEngine(ctx);
  for (const x of settlements) {
    if (!(x.payout >= 0 && x.payout <= 1)) throw new SenderError(`shadow quote ${x.ref}: bad payout`);
    const q = ctx.db.shadowQuote.ref.find(x.ref);
    if (!q || q.settledPnlUsd !== undefined || !(q.filledShares > 0)) continue;
    const perShare = q.side === 'BUY' ? x.payout - q.price : q.price - x.payout;
    ctx.db.shadowQuote.ref.update({ ...q, status: q.status === 'open' ? 'cancelled' : q.status, settledPnlUsd: q.filledShares * perShare, updatedAt: ctx.timestamp });
  }
});

/** Advances open quotes from the trade tape: fills only grow, the queue ahead only shrinks. */
export const updateShadowQuotes = spacetimedb.reducer({ updates: t.array(ShadowQuoteUpdateInput) }, (ctx, { updates }) => {
  requireEngine(ctx);
  for (const u of updates) {
    const q = ctx.db.shadowQuote.ref.find(u.ref);
    if (!q || q.status !== 'open') continue;
    const filledShares = Math.max(q.filledShares, clamp(u.filledShares, 0, q.size));
    ctx.db.shadowQuote.ref.update({
      ...q,
      filledShares,
      queueAhead: Number.isFinite(u.queueAhead) ? clamp(u.queueAhead, 0, q.queueAhead) : q.queueAhead,
      filledAt: q.filledAt ?? (filledShares > 0 ? ctx.timestamp : undefined),
      status: filledShares >= q.size - 1e-6 ? 'filled' : u.cancel ? 'cancelled' : 'open',
      updatedAt: ctx.timestamp,
    });
  }
});

/** Records what fills were worth later; each horizon is written once. */
export const scoreShadowQuotes = spacetimedb.reducer({ scores: t.array(ShadowMarkoutInput) }, (ctx, { scores }) => {
  requireEngine(ctx);
  const finite = (x: number | undefined) => (x !== undefined && Number.isFinite(x) ? x : undefined);
  for (const s of scores) {
    const q = ctx.db.shadowQuote.ref.find(s.ref);
    if (!q || !(q.filledShares > 0)) continue;
    ctx.db.shadowQuote.ref.update({
      ...q,
      markoutOneMin: q.markoutOneMin ?? finite(s.markoutOneMin),
      markoutFiveMin: q.markoutFiveMin ?? finite(s.markoutFiveMin),
      markoutThirtyMin: q.markoutThirtyMin ?? finite(s.markoutThirtyMin),
      updatedAt: ctx.timestamp,
    });
  }
});

/** Adds one accrual per policy and market to its UTC day; a sample already counted is ignored. */
export const accrueShadowDays = spacetimedb.reducer({ items: t.array(ShadowAccrualInput) }, (ctx, { items }) => {
  requireEngine(ctx);
  const nowMin = Number(now(ctx) / (60n * MICROS_PER_SEC));
  for (const a of items) {
    if (!a.policy || !a.conditionId) throw new SenderError('shadow accrual: policy and conditionId required');
    if (a.sampleMin > nowMin + 2) throw new SenderError('shadow accrual: sample lies in the future');
    const amounts = [a.rewardUsd, a.fillPnlUsd, a.markoutUsd, a.inventoryShares, a.inventoryMarkUsd];
    if (amounts.some(x => !Number.isFinite(x))) throw new SenderError('shadow accrual: amounts must be finite');
    const utc = Math.floor(a.sampleMin / 1440);
    const key = `${utc}:${a.policy}:${a.conditionId}`;
    const old = ctx.db.shadowQuoteDay.key.find(key);
    if (old && a.sampleMin <= old.lastSampleMin) continue;
    const row = {
      key,
      utcDay: utc,
      policy: a.policy,
      conditionId: a.conditionId,
      rewardUsd: (old?.rewardUsd ?? 0) + a.rewardUsd,
      fillPnlUsd: (old?.fillPnlUsd ?? 0) + a.fillPnlUsd,
      markoutUsd: (old?.markoutUsd ?? 0) + a.markoutUsd,
      inventoryShares: a.inventoryShares,
      inventoryMarkUsd: a.inventoryMarkUsd,
      minutesQuoted: Math.min(1440, (old?.minutesQuoted ?? 0) + a.minutes),
      lastSampleMin: a.sampleMin,
      updatedAt: ctx.timestamp,
    };
    if (old) ctx.db.shadowQuoteDay.key.update(row);
    else ctx.db.shadowQuoteDay.insert(row);
  }
});

function requireJson(what: string, text: string) {
  // cut-off JSON is worse than a refusal, so nothing here is truncated
  if (text.length > 500_000) throw new SenderError(`${what}: too large (${text.length} characters)`);
  try {
    JSON.parse(text);
  } catch {
    throw new SenderError(`${what}: not valid JSON`);
  }
}

/** Stores a finished backtest; a result that is written is never revised. */
export const recordBacktestRun = spacetimedb.reducer({ run: BacktestRunInput }, (ctx, { run }) => {
  requireEngine(ctx);
  if (!run.id || !run.strategy) throw new SenderError('backtest run: id and strategy required');
  if (ctx.db.backtestRun.id.find(run.id)) return;
  requireJson('backtest params', run.params);
  requireJson('backtest detail', run.detail);
  if ([run.pnlUsd, run.pnlLowUsd ?? 0, run.pnlHighUsd ?? 0].some(x => !Number.isFinite(x))) throw new SenderError('backtest run: PnL must be finite');
  ctx.db.backtestRun.insert({ ...run, events: run.events ?? 0, createdAt: ctx.timestamp });
});

/** Stores forecast bands before the fact; a band that exists is left alone. */
export const insertPathBands = spacetimedb.reducer({ bands: t.array(PathBandInput) }, (ctx, { bands }) => {
  requireEngine(ctx);
  const nowMin = Number(now(ctx) / (60n * MICROS_PER_SEC));
  for (const b of bands) {
    if (!b.conditionId || !b.model || !(b.horizonMin > 0)) throw new SenderError('path band: conditionId, model and horizonMin required');
    // a "forecast" written after its horizon would be scored on what it already saw
    if (b.madeAtMin > nowMin + 2 || b.madeAtMin + b.horizonMin <= nowMin) throw new SenderError('path band: must be made now, for a horizon still ahead');
    if (![b.q10, b.q50, b.q90, b.priceAtMade].every(x => x >= 0 && x <= 1) || b.q10 > b.q50 || b.q50 > b.q90) throw new SenderError('path band: need 0 ≤ q10 ≤ q50 ≤ q90 ≤ 1');
    const key = `${b.conditionId}:${b.madeAtMin}:${b.horizonMin}:${b.model}`;
    if (ctx.db.pathBand.key.find(key)) continue;
    ctx.db.pathBand.insert({ ...b, key, createdAt: ctx.timestamp, realized: undefined, scoredAt: undefined });
  }
});

/** Scores bands against the realized price: once, and only after the horizon has passed. */
export const scorePathBands = spacetimedb.reducer({ scores: t.array(PathBandScoreInput) }, (ctx, { scores }) => {
  requireEngine(ctx);
  const nowMin = Number(now(ctx) / (60n * MICROS_PER_SEC));
  for (const s of scores) {
    const b = ctx.db.pathBand.key.find(s.key);
    if (!b || b.scoredAt !== undefined || b.madeAtMin + b.horizonMin > nowMin) continue;
    if (!(s.realized >= 0 && s.realized <= 1)) continue;
    ctx.db.pathBand.key.update({ ...b, realized: s.realized, scoredAt: ctx.timestamp });
    if (b.model === ADAPTIVE_BAND) adaptBand(ctx, b.horizonMin, s.realized < b.q10 || s.realized > b.q90);
  }
});

/** One step of the adaptive width, in the same transaction that scores the band. */
function adaptBand(ctx: Ctx, horizonMin: number, missed: boolean) {
  const key = `${ADAPTIVE_BAND}:${horizonMin}`;
  const old = ctx.db.bandScale.key.find(key);
  const step = ADAPTIVE_RATE * ((missed ? 1 : 0) - ADAPTIVE_MISS_RATE);
  const row = {
    key,
    model: ADAPTIVE_BAND,
    horizonMin,
    scale: clamp((old?.scale ?? 1) * Math.exp(step), 0.1, 3),
    n: (old?.n ?? 0) + 1,
    misses: (old?.misses ?? 0) + (missed ? 1 : 0),
    updatedAt: ctx.timestamp,
  };
  if (old) ctx.db.bandScale.key.update(row);
  else ctx.db.bandScale.insert(row);
}

/** What decisions would have returned; the first score of a decision stands. */
export const recordDecisionScores = spacetimedb.reducer({ scores: t.array(DecisionScoreInput) }, (ctx, { scores }) => {
  requireEngine(ctx);
  for (const s of scores) {
    if (ctx.db.decisionScore.decisionRef.find(s.decisionRef)) continue;
    const d = ctx.db.decision.ref.find(s.decisionRef);
    if (!d) throw new SenderError(`unknown decision ${s.decisionRef}`);
    if (s.horizon !== 'time' && s.horizon !== 'resolution') throw new SenderError(`decision score: bad horizon ${s.horizon}`);
    if (![s.entryPrice, s.exitPrice, s.feeUsdPerShare, s.returnPerUsd].every(Number.isFinite)) throw new SenderError('decision score: amounts must be finite');
    ctx.db.decisionScore.insert({ ...s, sessionId: d.sessionId, scoredAt: ctx.timestamp });
  }
});

export const upsertConfirmWeights = spacetimedb.reducer({ rows: t.array(ConfirmWeightInput) }, (ctx, { rows }) => {
  requireEngine(ctx);
  for (const r of rows) {
    if (!r.name) throw new SenderError('confirm weight: name required');
    if (![r.hitRate, r.low, r.high].every(x => x >= 0 && x <= 1)) throw new SenderError('confirm weight: rates must lie in 0..1');
    requireJson('confirm weight pairs', r.pairs);
    const row = { ...r, updatedAt: ctx.timestamp };
    if (ctx.db.confirmWeight.name.find(r.name)) ctx.db.confirmWeight.name.update(row);
    else ctx.db.confirmWeight.insert(row);
  }
});

export const upsertCatalysts = spacetimedb.reducer({ rows: t.array(CatalystInput) }, (ctx, { rows }) => {
  requireEngine(ctx);
  for (const r of rows) {
    if (!r.key || !r.source) throw new SenderError('catalyst: key and source required');
    if (!CATALYST_KINDS.includes(r.kind)) throw new SenderError(`catalyst: bad kind ${r.kind}`);
    const row = { ...r, title: r.title.slice(0, 300), conditionIds: r.conditionIds.slice(0, 500), retrievedAt: ctx.timestamp };
    if (ctx.db.catalyst.key.find(r.key)) ctx.db.catalyst.key.update(row);
    else ctx.db.catalyst.insert(row);
  }
});

/** Writes candidates down at the moment they are found; a key that exists is left alone. */
export const insertShadowCandidates = spacetimedb.reducer({ rows: t.array(ShadowCandidateInput) }, (ctx, { rows }) => {
  requireEngine(ctx);
  for (const r of rows) {
    if (!r.key || !r.kind) throw new SenderError('shadow candidate: key and kind required');
    if (![r.entryPrice, r.midPrice, r.feePerShare, r.edgeUsd].every(x => Number.isFinite(x) && x >= 0)) throw new SenderError(`shadow candidate ${r.key}: bad amounts`);
    requireJson('shadow candidate detail', r.detail);
    if (ctx.db.shadowCandidate.key.find(r.key)) continue;
    ctx.db.shadowCandidate.insert({
      ...r,
      title: r.title.slice(0, 300),
      status: 'open',
      foundAt: ctx.timestamp,
      lastSeenAt: ctx.timestamp,
      seenCount: 1,
      payout: undefined,
      netPerShare: undefined,
      disputed: undefined,
      scoredAt: undefined,
    });
  }
});

/** A candidate was still there on a later scan, or has gone. */
export const sightShadowCandidates = spacetimedb.reducer({ sightings: t.array(ShadowSightingInput) }, (ctx, { sightings }) => {
  requireEngine(ctx);
  for (const x of sightings) {
    const c = ctx.db.shadowCandidate.key.find(x.key);
    if (!c || c.status !== 'open') continue;
    if (x.ended) ctx.db.shadowCandidate.key.update({ ...c, status: 'ended' });
    else {
      ctx.db.shadowCandidate.key.update({
        ...c,
        edgeUsd: Number.isFinite(x.edgeUsd) ? Math.max(c.edgeUsd, x.edgeUsd) : c.edgeUsd,
        lastSeenAt: ctx.timestamp,
        seenCount: c.seenCount + 1,
      });
    }
  }
});

/** Scores candidates from the venue's payout, once. */
export const scoreShadowCandidates = spacetimedb.reducer({ outcomes: t.array(ShadowOutcomeInput) }, (ctx, { outcomes }) => {
  requireEngine(ctx);
  for (const o of outcomes) {
    if (!(o.payout >= 0 && o.payout <= 1)) throw new SenderError(`shadow candidate ${o.key}: bad payout`);
    const c = ctx.db.shadowCandidate.key.find(o.key);
    if (!c || c.status === 'scored') continue;
    ctx.db.shadowCandidate.key.update({
      ...c,
      status: 'scored',
      payout: o.payout,
      netPerShare: o.payout - c.entryPrice - c.feePerShare,
      disputed: o.disputed,
      scoredAt: ctx.timestamp,
    });
  }
});

/** Adds to the trial ledger. A trial that was written is never revised, or the count could be gamed. */
export const recordStrategyTrials = spacetimedb.reducer({ trials: t.array(StrategyTrialInput) }, (ctx, { trials }) => {
  requireEngine(ctx);
  for (const x of trials) {
    if (!x.id || !x.family) throw new SenderError('strategy trial: id and family required');
    if (![x.effect, x.low ?? 0, x.high ?? 0, x.pValue ?? 0].every(Number.isFinite)) throw new SenderError('strategy trial: numbers must be finite');
    requireJson('strategy trial detail', x.detail);
    if (ctx.db.strategyTrial.id.find(x.id)) continue;
    ctx.db.strategyTrial.insert({ ...x, createdAt: ctx.timestamp });
  }
});

export const upsertFittedParams = spacetimedb.reducer({ rows: t.array(FittedParamInput) }, (ctx, { rows }) => {
  requireEngine(ctx);
  for (const r of rows) {
    if (!r.key || !r.kind) throw new SenderError('fitted param: key and kind required');
    requireJson('fitted param value', r.value);
    requireJson('fitted param detail', r.detail);
    const row = { ...r, updatedAt: ctx.timestamp };
    if (ctx.db.fittedParam.key.find(r.key)) ctx.db.fittedParam.key.update(row);
    else ctx.db.fittedParam.insert(row);
  }
});

/** Counts comparisons of the ledger with the venue; the day is the database's. */
export const recordReconcileChecks = spacetimedb.reducer(
  { sessionId: t.u64(), checks: t.u32(), mismatches: t.u32(), venueFills: t.u32() },
  (ctx, { sessionId, checks, mismatches, venueFills }) => {
    requireEngine(ctx);
    if (requireSession(ctx, sessionId).mode !== 'live') throw new SenderError('only live sessions are reconciled');
    if (mismatches > checks) throw new SenderError('more mismatches than checks');
    const key = `${utcDay(ctx)}:${sessionId}`;
    const old = ctx.db.reconcileDay.key.find(key);
    const row = {
      key,
      sessionId,
      utcDay: utcDay(ctx),
      checks: (old?.checks ?? 0) + checks,
      mismatches: (old?.mismatches ?? 0) + mismatches,
      venueFills: (old?.venueFills ?? 0) + venueFills,
      updatedAt: ctx.timestamp,
    };
    if (old) ctx.db.reconcileDay.key.update(row);
    else ctx.db.reconcileDay.insert(row);
  }
);

/** One row per feed. The failure count and streak are kept here so every worker agrees on them. */
export const recordFeedPolls = spacetimedb.reducer({ polls: t.array(FeedPollInput) }, (ctx, { polls }) => {
  requireEngine(ctx);
  for (const p of polls) {
    if (!p.feed) throw new SenderError('feed required');
    const old = ctx.db.feedHealth.feed.find(p.feed);
    const row = {
      feed: p.feed,
      lastOkAt: p.ok ? ctx.timestamp : old?.lastOkAt,
      consecutiveFailures: p.ok ? 0 : (old?.consecutiveFailures ?? 0) + 1,
      itemsDay: p.itemsDay,
      medianLagSec: p.medianLagSec !== undefined && Number.isFinite(p.medianLagSec) ? p.medianLagSec : undefined,
      failingSince: p.ok ? undefined : (old?.failingSince ?? ctx.timestamp),
      lastError: p.ok ? '' : p.error.slice(0, 500),
      updatedAt: ctx.timestamp,
    };
    if (old) ctx.db.feedHealth.feed.update(row);
    else ctx.db.feedHealth.insert(row);
  }
});

// ───────────────────────────── restoring the record ─────────────────────────────

interface IdTable<R> {
  id: { find(id: bigint): R | null | undefined; delete(id: bigint): boolean };
  insert(row: R): R;
}

/**
 * Puts rows back under the ids they had, so everything that refers to them
 * still does. Inserting an explicit id leaves the id counter where it was, and
 * the next ordinary insert would then collide with a restored row; so the
 * counter is walked up to each id instead.
 */
function restoreIds<R extends { id: bigint }>(name: string, table: IdTable<R>, rows: R[], same: (a: R, b: R) => boolean) {
  for (const row of [...rows].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (row.id === 0n) throw new SenderError(`${name}: row without an id`);
    const old = table.id.find(row.id);
    if (old) {
      if (same(old, row)) continue;
      throw new SenderError(`${name} ${row.id} is already a different row: restore into a freshly published database, before the engine starts`);
    }
    let placed = table.insert({ ...row, id: 0n });
    while (placed.id < row.id) {
      table.id.delete(placed.id);
      placed = table.insert({ ...row, id: 0n });
    }
    if (placed.id !== row.id) {
      table.id.delete(placed.id);
      table.insert(row);
    }
  }
}

function sameTime(a: Timestamp, b: Timestamp): boolean {
  return a.microsSinceUnixEpoch === b.microsSinceUnixEpoch;
}

/**
 * Writes exported rows back after a publish that had to wipe the database
 * (`npm run record:import`). It only ever adds rows that are missing: nothing
 * that exists is changed, so running it twice is harmless. Live approval is
 * never restored — a wiped database has to be approved again by an admin.
 */
export const restoreRecord = spacetimedb.reducer(
  {
    session: t.array(recordRows.session),
    seedFile: t.array(recordRows.seedFile),
    sessionMarket: t.array(recordRows.sessionMarket),
    market: t.array(recordRows.market),
    newsItem: t.array(recordRows.newsItem),
    signal: t.array(recordRows.signal),
    agentForecast: t.array(recordRows.agentForecast),
    decision: t.array(recordRows.decision),
    tradeOrder: t.array(recordRows.tradeOrder),
    venueFill: t.array(recordRows.venueFill),
    position: t.array(recordRows.position),
    equityPoint: t.array(recordRows.equityPoint),
    agent: t.array(recordRows.agent),
    evolutionTrial: t.array(recordRows.evolutionTrial),
    memNode: t.array(recordRows.memNode),
    memEdge: t.array(recordRows.memEdge),
    llmUsage: t.array(recordRows.llmUsage),
    calibrationSample: t.array(recordRows.calibrationSample),
    calibrator: t.array(recordRows.calibrator),
    reflex: t.array(recordRows.reflex),
    equityLink: t.array(recordRows.equityLink),
    equitySignal: t.array(recordRows.equitySignal),
    equityOrder: t.array(recordRows.equityOrder),
    shadowQuote: t.array(recordRows.shadowQuote),
    shadowQuoteDay: t.array(recordRows.shadowQuoteDay),
    backtestRun: t.array(recordRows.backtestRun),
    pathBand: t.array(recordRows.pathBand),
    bandScale: t.array(recordRows.bandScale),
    decisionScore: t.array(recordRows.decisionScore),
    shadowCandidate: t.array(recordRows.shadowCandidate),
    strategyTrial: t.array(recordRows.strategyTrial),
    fittedParam: t.array(recordRows.fittedParam),
    reconcileDay: t.array(recordRows.reconcileDay),
  },
  (ctx, r) => {
    requireEngine(ctx);
    const db = ctx.db;
    const sessions = r.session.map(s => {
      const live = s.mode === 'live' && !['killed', 'archived', 'stopped'].includes(s.status);
      return {
        ...s,
        liveApproved: false,
        status: live ? 'pending_approval' : s.status,
        statusReason: live ? 'restored: live trading requires admin approval' : s.statusReason,
      };
    });
    const created = <R extends { createdAt: Timestamp }>(a: R, b: R) => sameTime(a.createdAt, b.createdAt);
    restoreIds('session', db.session, sessions, created);
    syncAccessForNewSessions(ctx, sessions.map(s => s.owner));
    restoreIds('seed_file', db.seedFile, r.seedFile, (a, b) => a.sessionId === b.sessionId && a.path === b.path);
    restoreIds('session_market', db.sessionMarket, r.sessionMarket, (a, b) => sameTime(a.addedAt, b.addedAt));
    restoreIds('news_item', db.newsItem, r.newsItem, (a, b) => a.hash === b.hash);
    restoreIds('signal', db.signal, r.signal, (a, b) => a.ref === b.ref);
    restoreIds('agent_forecast', db.agentForecast, r.agentForecast, created);
    restoreIds('decision', db.decision, r.decision, (a, b) => a.ref === b.ref);
    restoreIds('trade_order', db.tradeOrder, r.tradeOrder, (a, b) => a.ref === b.ref);
    restoreIds('position', db.position, r.position, (a, b) => sameTime(a.openedAt, b.openedAt));
    restoreIds('equity_point', db.equityPoint, r.equityPoint, (a, b) => sameTime(a.ts, b.ts));
    restoreIds('agent', db.agent, r.agent, created);
    restoreIds('evolution_trial', db.evolutionTrial, r.evolutionTrial, created);
    restoreIds('mem_node', db.memNode, r.memNode, (a, b) => a.key === b.key);
    restoreIds('mem_edge', db.memEdge, r.memEdge, (a, b) => a.key === b.key);
    restoreIds('calibration_sample', db.calibrationSample, r.calibrationSample, created);
    restoreIds('equity_signal', db.equitySignal, r.equitySignal, (a, b) => a.ref === b.ref);
    for (const x of r.venueFill) if (!db.venueFill.key.find(x.key)) db.venueFill.insert(x);
    for (const x of r.market) if (!db.market.conditionId.find(x.conditionId)) db.market.insert(x);
    for (const x of r.llmUsage) if (!db.llmUsage.key.find(x.key)) db.llmUsage.insert(x);
    for (const x of r.calibrator) if (!db.calibrator.component.find(x.component)) db.calibrator.insert(x);
    for (const x of r.reflex) if (!db.reflex.key.find(x.key)) db.reflex.insert(x);
    for (const x of r.equityLink) if (!db.equityLink.key.find(x.key)) db.equityLink.insert(x);
    for (const x of r.equityOrder) if (!db.equityOrder.ref.find(x.ref)) db.equityOrder.insert(x);
    for (const x of r.shadowQuote) if (!db.shadowQuote.ref.find(x.ref)) db.shadowQuote.insert(x);
    for (const x of r.shadowQuoteDay) if (!db.shadowQuoteDay.key.find(x.key)) db.shadowQuoteDay.insert(x);
    for (const x of r.backtestRun) if (!db.backtestRun.id.find(x.id)) db.backtestRun.insert(x);
    for (const x of r.pathBand) if (!db.pathBand.key.find(x.key)) db.pathBand.insert(x);
    for (const x of r.bandScale) if (!db.bandScale.key.find(x.key)) db.bandScale.insert(x);
    for (const x of r.decisionScore) if (!db.decisionScore.decisionRef.find(x.decisionRef)) db.decisionScore.insert(x);
    for (const x of r.shadowCandidate) if (!db.shadowCandidate.key.find(x.key)) db.shadowCandidate.insert(x);
    for (const x of r.strategyTrial) if (!db.strategyTrial.id.find(x.id)) db.strategyTrial.insert(x);
    for (const x of r.fittedParam) if (!db.fittedParam.key.find(x.key)) db.fittedParam.insert(x);
    for (const x of r.reconcileDay) if (!db.reconcileDay.key.find(x.key)) db.reconcileDay.insert(x);
  }
);

// ───────────────────────────── System-1 reflexes ─────────────────────────────

export const upsertReflexes = spacetimedb.reducer({ reflexes: t.array(ReflexInput) }, (ctx, { reflexes }) => {
  requireEngine(ctx);
  for (const r of reflexes) {
    if (!['noul', 'choice', 'score'].includes(r.qtype)) throw new SenderError(`bad qtype ${r.qtype}`);
    if (r.criteriaKeys.length !== r.criteriaText.length) throw new SenderError('criteria keys/text length mismatch');
    const existing = ctx.db.reflex.key.find(r.key);
    const fields = {
      ...r,
      instructions: r.instructions.slice(0, 4000),
      candidateInstructions: r.candidateInstructions.slice(0, 4000),
      coachNote: r.coachNote.slice(0, 2000),
      threshold: clamp(r.threshold, 0, 1),
      candidateThreshold: clamp(r.candidateThreshold, 0, 1),
      updatedAt: ctx.timestamp,
    };
    if (existing) ctx.db.reflex.key.update({ ...existing, ...fields });
    else
      ctx.db.reflex.insert({
        ...fields,
        nFired: 0,
        nResolved: 0,
        brier: 0,
        hitRate: 0,
        avgLatencyMs: 0,
      });
  }
});

export const recordReflexStats = spacetimedb.reducer({ stats: t.array(ReflexStatsInput) }, (ctx, { stats }) => {
  requireEngine(ctx);
  for (const s of stats) {
    const r = ctx.db.reflex.key.find(s.key);
    if (!r) continue;
    ctx.db.reflex.key.update({
      ...r,
      nFired: r.nFired + s.firedDelta,
      nResolved: s.nResolved,
      brier: s.brier,
      hitRate: s.hitRate,
      avgLatencyMs: s.avgLatencyMs,
      updatedAt: ctx.timestamp,
    });
  }
});

// Admins can switch a reflex off (or back on) from the UI.
export const setReflexEnabled = spacetimedb.reducer({ key: t.string(), enabled: t.bool() }, (ctx, { key, enabled }) => {
  requireAdmin(ctx);
  const r = ctx.db.reflex.key.find(key);
  if (!r) throw new SenderError(`no reflex ${key}`);
  ctx.db.reflex.key.update({ ...r, enabled, updatedAt: ctx.timestamp });
});
