// The decision + evaluation plane. Deterministic: no model calls, every rule
// written down, every verdict (approved or rejected, with reasons) recorded.
//
// The playbooks that read a signal live in strategies.ts; this module is what
// they all share — fresh books, gates, confirmations, sizing and execution.
import {
  combineConfirmations,
  CONFIRMATIONS,
  REASON_CLASS,
  decisionStatus,
  independentOutlets,
  maxStakeUsd,
  MIN_CONFIRMATIONS,
  MIN_OUTSIDE_CONFIRMATIONS,
  nextCatalystMs,
  nextRecheck,
  preTradeReasons,
  reason,
  sizePosition,
  strategyRoom,
  supervisorRefusal,
  type BookLevel,
  type Confirmation,
  type ConfirmationName,
  type OutletReport,
  type DecisionStatus,
  type Reason,
  type RiskLimits,
} from '@midas/core';
import type { DecisionInput, Market, Signal } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { confirmWeights } from '../learn/confirm-weights';
import { logger } from '../log';
import { haltAll } from '../stdb';
import { msFromTs } from '../util/time';
import { task, type Handler, type TaskInput } from '../ledger/types';
import { marketTrust } from '../learn/pooling';
import { accountFor, ARB, sessionLock, strategyEnabled } from './account';
import { execute, liveBlock, openPosition, takerFee } from './executor';
import { reflexBlock } from './reflex-gate';
import { STRATEGIES, staleAfterMin, type Candidate } from './strategies';
import { restingBlock } from './resting';
import { input as sparse } from '../util/inputs';
import { byUnique } from '../util/rows';
import { venueFor } from '../venues';

const log = logger('decide');

/** Cash committed to open BUY orders that have not filled yet. */
export function restingBuys(ctx: EngineCtx, sessionId: bigint): { usd: number; byMarket: Map<string, number> } {
  const byMarket = new Map<string, number>();
  let usd = 0;
  for (const o of ctx.conn.db.tradeOrder.sessionId.filter(sessionId)) {
    if (o.status !== 'open' || o.side !== 'BUY') continue;
    const v = Math.max(0, o.size - o.filledSize) * o.price;
    usd += v;
    byMarket.set(o.conditionId, (byMarket.get(o.conditionId) ?? 0) + v);
  }
  return { usd, byMarket };
}

/**
 * Capital each strategy has committed: open positions plus resting BUY orders.
 * A position counts at the larger of its cost and its mark, so neither a gain
 * nor a loss on paper frees budget.
 */
export function openByStrategy(ctx: EngineCtx, sessionId: bigint): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (strategy: string, usd: number) => {
    out[strategy] = (out[strategy] ?? 0) + usd;
  };
  for (const p of ctx.conn.db.position.sessionId.filter(sessionId)) if (!p.closed) add(p.strategy, Math.max(p.costUsd, p.shares * p.markPrice));
  for (const o of ctx.conn.db.tradeOrder.sessionId.filter(sessionId)) {
    if (o.status === 'open' && o.side === 'BUY') add(o.strategy, Math.max(0, o.size - o.filledSize) * o.price);
  }
  return out;
}

/**
 * Half the 10–90% band of the latest path forecast at the signal's half-life:
 * how far this market normally wanders over that time with no news at all.
 * Reads what the forecast task stored and never calls a model; a band older
 * than `config.bands.maxAgeMin` describes another market mood and is ignored.
 */
export function noiseHalfWidth(ctx: Pick<EngineCtx, 'conn'>, conditionId: string, halfLifeMin: number, nowMs = Date.now()): number | undefined {
  const path = [...ctx.conn.db.pathForecast.conditionId.filter(conditionId)].sort((a, b) =>
    Number(b.createdAt.microsSinceUnixEpoch - a.createdAt.microsSinceUnixEpoch)
  )[0];
  if (!path || nowMs - msFromTs(path.createdAt) > config.bands.maxAgeMin * 60_000) return undefined;
  if (path.q10.length === 0 || path.q10.length !== path.q90.length || !(path.stepSec > 0)) return undefined;
  const i = Math.min(path.q10.length - 1, Math.max(0, Math.ceil((halfLifeMin * 60) / path.stepSec) - 1));
  const w = (path.q90[i] - path.q10[i]) / 2;
  return Number.isFinite(w) && w > 0 ? w : undefined;
}

/** Median YES mid over the hour that ended ten minutes before the news. */
function preNewsMid(ctx: EngineCtx, conditionId: string, newsMs: number): number | undefined {
  const closes = ctx.hub
    .bars1m(conditionId, newsMs - 60 * 60_000)
    .filter(b => b.tsMs <= newsMs - 10 * 60_000)
    .map(b => b.close)
    .sort((a, b) => a - b);
  return closes.length >= 3 ? closes[Math.floor(closes.length / 2)] : undefined;
}

/** What other news items said about this market, for `independentOutlets`. */
function otherReports(ctx: EngineCtx, signal: Signal): OutletReport[] {
  const out: OutletReport[] = [];
  for (const s of ctx.conn.db.signal.conditionId.filter(signal.conditionId)) {
    const n = s.newsId === signal.newsId ? undefined : ctx.conn.db.newsItem.id.find(s.newsId);
    if (n) out.push({ newsId: n.id, source: n.source, title: n.title, publishedMs: msFromTs(n.publishedAt), expectedDelta: s.expectedDelta });
  }
  return out;
}

/** Lines of evidence that agree with the proposed direction, by where they come from. */
function confirmations(ctx: EngineCtx, signal: Signal, dir: number, mid: number) {
  const weights = confirmWeights(ctx.conn);
  const found: Confirmation[] = [];
  const add = (name: ConfirmationName) => found.push({ name, origin: CONFIRMATIONS[name].origin, conf: weights.conf(name) });
  if (signal.layer === 'pro' && signal.confidence > 0.3) add('pro supervisor');
  if (signal.layer !== 'reflex' && signal.disagreement < 0.5) add('swarm agreement');
  if (signal.analogCount >= 2 && Math.sign(signal.analogMeanDelta) === dir) add('historical analogs');
  // System-1 direction reflex from triage (refId news:<id>|<cid>)
  const refId = `news:${signal.newsId}|${signal.conditionId}`;
  for (const s of ctx.conn.db.calibrationSample.component.filter('reflex:news.direction')) {
    if (s.refId !== refId) continue;
    if ((dir > 0 && s.answer === 'up') || (dir < 0 && s.answer === 'down')) add('System-1 direction');
    break;
  }
  // market already moving our way since the signal
  if (Math.sign(mid - signal.probMarket) === dir && Math.abs(mid - signal.probMarket) > 0.005) add('price momentum');
  const news = ctx.conn.db.newsItem.id.find(signal.newsId);
  if (news && independentOutlets({ source: news.source, title: news.title, publishedMs: msFromTs(news.publishedAt) }, otherReports(ctx, signal), dir, Date.now()).length > 0) {
    add('independent outlet');
  }
  if (signal.primarySource === true && Math.sign(signal.expectedDelta) === dir) add('primary source');
  // The path forecast is not counted: the direction of a price path is close
  // to a coin flip, and its news overlay is this same signal read back. Its
  // band is used instead, as the noise a predicted move has to stand out from
  // (see noiseHalfWidth).
  return combineConfirmations(found, weights.correlated);
}

type DecidePayload = { signalRef: string; sessionId: string; mode: 'reflex' | 'signal'; attempt?: number };

/** How long a value signal may wait for its entry condition. */
const VALUE_RECHECK_MS = 6 * 3_600_000;
/** One more try for missing data; after that it is an outage, not a hiccup. */
const MAX_BLOCKED_RECHECKS = 1;
const BLOCKED_ALERT_EVERY_MS = 3_600_000;

// Per process: a second worker may repeat an alert, which is better than none.
const lastBlockedAlert = new Map<string, number>();

/** A decision that failed for want of data is an outage: say so, once an hour per cause and venue. */
function reportBlocked(ctx: EngineCtx, sessionId: bigint, m: Market, decisionRef: string, reasons: Reason[], nowMs = Date.now()) {
  const venue = venueFor(m.conditionId).id;
  ctx.activity({ sessionId, level: 'warn', kind: 'decision', message: `blocked on ${venue}: ${reasons.map(r => r.text).join('; ')} — ${m.question.slice(0, 90)}`, refId: decisionRef });
  for (const r of reasons) {
    if (REASON_CLASS[r.code] !== 'data') continue;
    const key = `${r.code}|${venue}`;
    if (nowMs - (lastBlockedAlert.get(key) ?? -Infinity) < BLOCKED_ALERT_EVERY_MS) continue;
    lastBlockedAlert.set(key, nowMs);
    // not awaited: the session's lock must not wait for a webhook
    void ctx.alerts.send('error', `decisions blocked on ${venue}: ${r.text} (${r.code})`).catch(err => log.warn('blocked alert failed', { err: String(err) }));
  }
}

export const decide: Handler = (ctx, task, p: DecidePayload) => sessionLock(p.sessionId, () => decideLocked(ctx, task, p));

const decideLocked: Handler = async (ctx, t, p: DecidePayload) => {
  const signal = byUnique(ctx.conn.db.signal.ref, p.signalRef);
  const s = ctx.conn.db.session.id.find(BigInt(p.sessionId));
  if (!signal || !s) return { result: { skipped: 'signal or session missing' } };
  const m = ctx.hub.market(signal.conditionId);
  if (!m) return { result: { skipped: 'market missing' } };
  const risk = s.risk as RiskLimits;
  const playbooks = STRATEGIES.filter(st => strategyEnabled(risk.strategy, st.id));
  // an arbitrage-only session has nothing to decide about a signal
  if (playbooks.length === 0) return { result: { skipped: 'session runs no signal strategy' } };

  const news = ctx.conn.db.newsItem.id.find(signal.newsId);
  const publishedMs = msFromTs(news ? news.publishedAt : signal.createdAt);
  // A recap of something older is as old as the thing it reports: the market
  // moved then, so both the move and the staleness are measured from there.
  const eventMs = news?.eventMs ?? 0;
  const newsMs = eventMs > 0 ? Math.min(eventMs, publishedMs) : publishedMs;

  const attempt = p.attempt ?? 0;
  /** The task that decides again, if this verdict leaves something to wait for. */
  const recheck = (status: DecisionStatus, strategy: string): TaskInput[] => {
    const staleMs = newsMs + staleAfterMin(signal.halfLifeMin) * 60_000;
    const valueMs = msFromTs(signal.createdAt) + VALUE_RECHECK_MS;
    // no candidate yet: the playbook that may wait longest decides
    const deadlineMs = strategy === 'value' ? valueMs : strategy === 'reaction' || !playbooks.some(st => st.id === 'value') ? staleMs : Math.max(staleMs, valueMs);
    const at = nextRecheck({
      status,
      attempt,
      nowMs: Date.now(),
      deadlineMs,
      maxWait: config.rechecks.waitMax,
      maxBlocked: MAX_BLOCKED_RECHECKS,
      delayMs: status === 'wait' ? Math.max(60_000, (signal.halfLifeMin / 4) * 60_000) : 60_000,
    });
    if (at === undefined) return [];
    const next = attempt + 1;
    return [task('decide', `decide:${p.signalRef}:${p.sessionId}:w${next}`, { ...p, attempt: next }, { sessionId: s.id, priority: t.priority, notBeforeMs: at })];
  };

  // One decision per (signal, session, attempt): the ledger delivers at least
  // once, and a retried task must find its earlier verdict instead of ordering
  // again. A recheck needs an attempt before it that was not final, so an
  // approval or a skip ends the chain whatever tasks still arrive.
  const refOf = (n: number) => `dec:${p.signalRef}:${p.sessionId}${n > 0 ? `:w${n}` : ''}`;
  const decisionRef = refOf(attempt);
  const done = byUnique(ctx.conn.db.decision.ref, decisionRef);
  // the process may have died between the verdict and queueing the recheck; its dedupe key makes a repeat harmless
  if (done) return { result: { skipped: 'already decided' }, followups: recheck(done.status as DecisionStatus, done.strategy) };
  if (attempt > 0) {
    const before = byUnique(ctx.conn.db.decision.ref, refOf(attempt - 1));
    if (before?.status !== 'wait' && before?.status !== 'blocked') return { result: { skipped: 'nothing to recheck' } };
  }
  // what is known so far, written down with every verdict
  const seen: { bestBid?: number; bestAsk?: number; bookAgeMs?: number } = {};
  /** No reasons = approved. `notes` are recorded after the reasons and carry no code. Returns the recheck, if any. */
  const record = async (c: Candidate | undefined, extra: Partial<{ sizeUsd: number; kelly: number; confirmations: number; confidence: number; which: string[] }>, reasons: Reason[], notes: string[] = []): Promise<TaskInput[]> => {
    const status = decisionStatus(reasons);
    const strategy = c?.strategy ?? (p.mode === 'reflex' ? 'reaction' : 'n/a');
    await ctx.conn.reducers.recordDecision({
      decision: sparse<DecisionInput>({
        ref: decisionRef,
        sessionId: s.id,
        conditionId: m.conditionId,
        signalRef: p.signalRef,
        action: c ? `BUY_${c.outcome}` : 'HOLD',
        strategy,
        fairProb: c ? (c.outcome === 'YES' ? c.p : 1 - c.p) : signal.probYes,
        marketPrice: c?.mid ?? ctx.hub.price(m.conditionId)?.mid ?? 0,
        edge: c?.edge ?? 0,
        kellyFraction: extra.kelly ?? 0,
        sizeUsd: extra.sizeUsd ?? 0,
        confirmations: extra.confirmations ?? 0,
        confidence: extra.confidence ?? 0,
        verdict: status === 'approved' ? 'approved' : 'rejected',
        reasons: [...reasons.map(r => r.text), ...notes].slice(0, 24),
        status,
        codes: reasons.map(r => r.code).slice(0, 24),
        ...seen,
        newsAgeMin: Math.max(0, (Date.now() - publishedMs) / 60_000),
        attempt,
        confirmedBy: extra.which ?? [],
        origin: p.mode,
        targetPrice: c?.plan.targetPrice,
        stopPrice: c?.plan.stopPrice,
        timeStopMicros: BigInt(Math.round(c?.plan.timeStopMs ?? 0)) * 1000n,
      }),
    });
    if (status === 'blocked') reportBlocked(ctx, s.id, m, decisionRef, reasons);
    return recheck(status, strategy);
  };

  // fresh books: memory is a hint, the venue is the truth
  const fetchBook = (outcome: 'YES' | 'NO') =>
    ctx.hub.freshBook(m.conditionId, outcome).catch(err => {
      log.warn('book fetch failed', { market: m.slug || m.conditionId.slice(0, 10), outcome, err: String(err) });
      return undefined;
    });
  const [yes, no] = await Promise.all([fetchBook('YES'), fetchBook('NO')]);
  if (!yes || !no) {
    const followups = await record(undefined, {}, [reason('no_book', 'could not fetch order book')]);
    return { result: { verdict: 'rejected', reason: 'no book' }, followups };
  }
  // The two sides are read in parallel and one can be slow, so the older counts.
  // Only the time of reading can make a book stale: the venue's own time is that
  // of its last change, and is written down without refusing a quiet market.
  const readAgeMs = Math.max(0, Date.now() - Math.min(yes.tsMs, no.tsMs));
  seen.bookAgeMs = Math.max(0, Date.now() - Math.min(yes.venueTsMs ?? yes.tsMs, no.venueTsMs ?? no.tsMs));
  if (yes.bids.length === 0 || yes.asks.length === 0) {
    const followups = await record(undefined, {}, [reason('one_sided_book', 'one-sided order book')]);
    return { result: { verdict: 'rejected', reason: 'one-sided book' }, followups };
  }
  const bestBid = yes.bids[0].price;
  const bestAsk = yes.asks[0].price;
  Object.assign(seen, { bestBid, bestAsk });
  const mid = (bestBid + bestAsk) / 2;
  const spread = Math.max(0, bestAsk - bestBid);
  ctx.hub.observe(m.conditionId, { mid, bid: bestBid, ask: bestAsk, tsMs: yes.tsMs });

  const acct = accountFor(ctx, s, m.conditionId);
  // Resting orders have not moved cash yet but will when they fill: they
  // count as spent, and as exposure, before anything new is sized.
  const resting = restingBuys(ctx, s.id);
  acct.cashUsd -= resting.usd;
  acct.exposureUsd += resting.usd;
  acct.exposureInMarketUsd += resting.byMarket.get(m.conditionId) ?? 0;
  const nowMs = Date.now();
  const input = {
    market: m, signal, risk, fittedTrust: marketTrust(ctx, m, signal.layer, risk.modelTrust), mode: p.mode, mid, spread, newsMs, preNewsMids: [...new Set([publishedMs, newsMs])].map(ms => preNewsMid(ctx, m.conditionId, ms)), nowMs,
    nextCatalystMs: nextCatalystMs([...ctx.conn.db.catalyst.iter()].map(c => ({ ...c, startMs: msFromTs(c.startsAt) })), m, nowMs),
  };
  const cands = playbooks
    .map(st => st.propose(input))
    .filter((c): c is Candidate => c !== undefined);
  if (cands.length === 0) {
    const followups = await record(undefined, {}, [reason('no_strategy', 'no strategy applies (move too small / strategy filter)')]);
    return { result: { verdict: 'rejected' }, followups };
  }
  // a strategy whose capital budget is used up must not crowd out one that can still trade
  const committed = openByStrategy(ctx, s.id);
  const roomFor = (strategy: string) => strategyRoom({ caps: s.strategyCaps, bankrollUsd: acct.equityUsd, openByStrategy: committed, strategy });
  const blockers = (x: Candidate) => x.reasons.length + (roomFor(x.strategy) > 0 ? 0 : 1);
  // best candidate: fewest blockers, then largest edge
  cands.sort((a, b) => blockers(a) - blockers(b) || b.edge - a.edge);
  const c = cands[0];
  // while live orders may not rest (trade/resting.ts) the candidate is sized and gated as a taker
  if (s.mode === 'live' && c.postOnly) c.postOnly = restingBlock(ctx, m.conditionId) === undefined;
  const dir = c.outcome === 'YES' ? 1 : -1;
  const reasons = [...c.reasons];
  // A condition may pass while the forecast behind it goes out of date: news that
  // moved the price against this signal would make its edge look larger.
  if (attempt > 0) {
    const newer = [...ctx.conn.db.signal.conditionId.filter(m.conditionId)].find(x => x.ref !== signal.ref && x.createdAt.microsSinceUnixEpoch > signal.createdAt.microsSinceUnixEpoch);
    if (newer) reasons.push(reason('superseded', `a newer ${newer.layer} signal exists for this market`));
  }
  // recorded with the verdict, but no reason to reject
  const notes: string[] = [];
  if (newsMs < publishedMs) notes.push(`event ${((publishedMs - newsMs) / 3_600_000).toFixed(1)} h before publication`);
  if (readAgeMs > config.books.maxAgeMs) reasons.push(reason('stale_book', `order book read ${(readAgeMs / 1000).toFixed(1)} s ago (limit ${(config.books.maxAgeMs / 1000).toFixed(0)})`));

  if (c.strategy === 'reaction') {
    const noise = noiseHalfWidth(ctx, m.conditionId, signal.halfLifeMin);
    if (noise === undefined) notes.push(`noise gate not applied: no path forecast from the last ${config.bands.maxAgeMin} min`);
    if (noise !== undefined && Math.abs(signal.expectedDelta) < 0.5 * noise) {
      reasons.push(reason('noise_band', `predicted move ${(100 * Math.abs(signal.expectedDelta)).toFixed(1)} pts is inside the market's normal noise (±${(100 * noise).toFixed(1)})`));
    }
  }
  const opposite = openPosition(ctx, s.id, m.conditionId, c.outcome === 'YES' ? 'NO' : 'YES');
  if (opposite) reasons.push(reason('opposite_side', 'holding the opposite side'));
  if (resting.byMarket.has(m.conditionId)) reasons.push(reason('resting_order', 'a resting order is already working on this market'));
  const existing = openPosition(ctx, s.id, m.conditionId, c.outcome);
  // a basket leg must keep its size: adding to it or exiting it would unbalance the hedge
  if (existing?.strategy === ARB || opposite?.strategy === ARB) reasons.push(reason('basket_leg', 'market is a leg of an open arbitrage basket'));
  // an add is booked under the strategy that opened the position, so that budget must have room too
  const owner = existing?.strategy || c.strategy;
  if (owner !== c.strategy && !(roomFor(owner) > 0)) reasons.push(reason('strategy_budget', `strategy budget: the open position belongs to ${owner}, which has used its share of capital`));
  reasons.push(
    ...preTradeReasons(acct, risk, {
      marketActive: m.active && !m.resolved,
      priceAgeSec: readAgeMs / 1000,
      spread,
      haltAll: haltAll(ctx.conn),
      sessionRunning: s.status === 'running',
      isNewPosition: !existing,
      budget: { strategy: c.strategy, caps: s.strategyCaps, openByStrategy: committed },
    })
  );
  if (s.mode === 'live') {
    const block = liveBlock(ctx, s);
    if (block) reasons.push(reason('live_gate', block));
    const unproven = p.mode === 'reflex' ? reflexBlock(ctx.conn) : undefined;
    if (unproven) reasons.push(reason('reflex_unproven', unproven));
  }
  // correlated cluster: markets in the same event move together
  let clusterRoom = Infinity;
  if (m.eventId) {
    let cluster = 0;
    for (const pos of ctx.conn.db.position.sessionId.filter(s.id)) {
      if (pos.closed) continue;
      if (ctx.hub.market(pos.conditionId)?.eventId === m.eventId) cluster += pos.shares * pos.markPrice;
    }
    const cap = (risk.maxGrossExposurePct / 4) * acct.equityUsd;
    clusterRoom = cap - cluster;
    if (cluster >= cap) reasons.push(reason('cluster_cap', `event cluster exposure $${cluster.toFixed(0)} ≥ cap $${cap.toFixed(0)}`));
  }
  // ensemble agreement: ≥70% of forecasters on the trade's side of the price
  if (c.strategy === 'value') {
    const fs = [...ctx.conn.db.agentForecast.signalId.filter(signal.id)];
    if (fs.length >= 3) {
      const same = fs.filter(f => (dir > 0 ? f.probYes > mid : f.probYes < mid)).length / fs.length;
      if (same < 0.7) reasons.push(reason('forecaster_split', `only ${Math.round(100 * same)}% of forecasters agree on the side`));
    }
  }
  const conf = confirmations(ctx, signal, dir, mid);
  if (p.mode !== 'reflex') {
    if (conf.n < MIN_CONFIRMATIONS) reasons.push(reason('few_confirmations', `only ${conf.n} confirmation(s): ${conf.which.join(', ') || 'none'}`));
    if (conf.outside < MIN_OUTSIDE_CONFIRMATIONS) reasons.push(reason('no_outside_confirmation', `nothing from outside the headline confirms it (${conf.which.join(', ') || 'no confirmations'})`));
  }
  if (p.mode !== 'reflex' && signal.layer === 'pro' && signal.confidence === 0) reasons.push(supervisorRefusal(signal.rationale));

  const asks: BookLevel[] = (c.outcome === 'YES' ? yes : no).asks;
  const limits = maxStakeUsd(acct, risk);
  if (clusterRoom < limits.usd) {
    limits.usd = Math.max(0, clusterRoom);
    limits.binding = 'event cluster';
  }
  const budgetRoom = Math.min(roomFor(c.strategy), roomFor(owner));
  if (budgetRoom < limits.usd) {
    limits.usd = budgetRoom;
    limits.binding = 'strategy budget';
  }
  // never take more than 20% of the visible depth within 2¢ of the best price
  const best = asks[0]?.price ?? 1;
  const depthUsd = asks.filter(l => l.price <= best + 0.02).reduce((sum, l) => sum + l.size * l.price, 0);
  if (depthUsd > 0 && 0.2 * depthUsd < limits.usd) {
    limits.usd = 0.2 * depthUsd;
    limits.binding = '20% of visible depth';
  }
  const kellyMult = risk.kellyFraction * (p.mode === 'reflex' ? config.intel.reflexStakeFrac : 1) * Math.max(0.25, conf.conf || 0.5);
  const sizing = sizePosition({
    p: c.p,
    asks,
    equityUsd: acct.equityUsd,
    cashUsd: acct.cashUsd,
    kellyMultiplier: kellyMult,
    maxStakeUsd: limits.usd,
    minEdge: risk.minEdge,
    minShares: yes.minOrderSize ?? m.minOrderSize,
    fee: (shares, price) => (c.postOnly ? 0 : takerFee(m, shares, price)),
  });
  if (sizing.shares <= 0) reasons.push(reason('sizing', `sizing: ${sizing.reason} (binding: ${limits.binding})`));

  if (reasons.length > 0) {
    const followups = await record(c, { confirmations: conf.n, confidence: conf.conf, which: conf.which, kelly: sizing.fullKellyFraction }, reasons, notes);
    return { result: { verdict: 'rejected', reasons: reasons.map(r => r.text) }, followups };
  }

  const tick = m.tickSize || 0.01;
  const outcomeBid = (c.outcome === 'YES' ? yes : no).bids[0]?.price ?? 0;
  const limitPrice = c.postOnly ? Math.min(sizing.limitPrice, Number((outcomeBid + tick).toFixed(6))) : sizing.limitPrice;
  await record(
    c,
    { sizeUsd: sizing.stakeUsd, kelly: sizing.fullKellyFraction, confirmations: conf.n, confidence: conf.conf, which: conf.which },
    [],
    [`${c.strategy} ${c.outcome}: edge ${(100 * c.edge).toFixed(1)} pts, ${conf.which.join(', ') || 'reflex'}`, ...notes]
  );
  const fill = await execute(ctx, {
    session: s,
    market: m,
    outcome: c.outcome,
    side: 'BUY',
    size: sizing.shares,
    limitPrice,
    orderType: c.postOnly ? 'GTC' : 'FAK',
    postOnly: c.postOnly,
    decisionRef,
    levels: asks,
    bids: (c.outcome === 'YES' ? yes : no).bids,
    plan: c.plan,
    origin: p.mode,
    note: `${c.strategy} via ${signal.layer}`,
  });
  const msg = `${s.mode.toUpperCase()} ${c.strategy} BUY ${c.outcome} ${sizing.shares.toFixed(1)} @ ≤${limitPrice.toFixed(3)} ($${sizing.stakeUsd.toFixed(2)}) → ${fill.status} — ${m.question.slice(0, 90)}`;
  ctx.activity({ sessionId: s.id, level: 'info', kind: 'trade', message: msg, refId: decisionRef });
  await ctx.alerts.send('trade', msg);
  log.info('order', { session: s.id, market: m.slug || m.conditionId.slice(0, 10), status: fill.status, shares: sizing.shares.toFixed(1) });
  return { result: { verdict: 'approved', decisionRef, fill } };
};
