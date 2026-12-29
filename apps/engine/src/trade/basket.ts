// Executes a structural-arbitrage basket for one session: every leg bought in
// the same size against books fetched moments before, or nothing at all.
//
// A basket is riskless only while its structure holds, so it is sized for the
// day it does not: even if the event turns out not to be exhaustive (YES
// basket) or not exclusive (NO basket) the loss stays inside the session's
// per-position limit (`basketBreakLoss` in packages/core/src/arb.ts).
//
// Baskets are kept apart from the signal strategies. Positions are keyed by
// (market, outcome), so a shared leg would let one playbook's exit unbalance
// the other's hedge: a basket never opens on a market the session already
// trades, and decide.ts never trades a basket leg.
//
// Paper sessions execute. Live sessions are refused here and alerted by the
// scanner: filling several legs on a real book can stop half-way, and the
// unwind for that is not built or verified yet.
import {
  annualizedReturn,
  basketPayout,
  decisionStatus,
  makeFeeFn,
  planBasket,
  preTradeReasons,
  reason,
  strategyRoom,
  type BasketKind,
  type BasketLeg,
  type BasketPlan,
  type BookLevel,
  type Reason,
  type RiskLimits,
} from '@midas/core';
import type { DecisionInput } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import { toMarketInput } from '../market/hub';
import { haltAll } from '../stdb';
import { input } from '../util/inputs';
import { ref } from '../util/time';
import { venueFor, type OutcomeGroup, type VenueMarket } from '../venues';
import { accountFor, ARB, arbExposureUsd, sessionLock, strategyEnabled } from './account';
import { openByStrategy } from './decide';
import { execute } from './executor';

const log = logger('basket');

export interface BasketOpportunity {
  group: OutcomeGroup;
  kind: BasketKind;
}

export interface BasketResult {
  verdict: 'approved' | 'rejected' | 'skipped';
  reasons: string[];
  plan?: BasketPlan;
}

/** Days until the basket's capital comes back: the last leg's end date plus the resolution process. */
export function basketDays(group: OutcomeGroup, nowMs = Date.now()): number {
  const t = Date.parse(group.endDate);
  const days = Number.isFinite(t) ? Math.max(0, (t - nowMs) / 86_400_000) : config.arb.defaultDays;
  return days + config.arb.resolutionLagDays;
}

/** The plan inputs every caller must agree on: fees per leg, the profit floor and the time-value hurdle. */
export function basketTerms(group: OutcomeGroup, kind: BasketKind, asks: (m: VenueMarket) => { asks: BookLevel[]; minOrderSize?: number } | undefined) {
  const legs: BasketLeg[] = group.markets.map(m => {
    const book = asks(m);
    return { id: m.conditionId, asks: book?.asks ?? [], fee: makeFeeFn(m.feeRate, 'pq'), minShares: book?.minOrderSize ?? m.minOrderSize };
  });
  const days = basketDays(group);
  return {
    kind,
    legs,
    days,
    minProfitPerSet: config.arb.minProfitPerSet * basketPayout(kind, legs.length),
    hurdleReturn: (config.arb.hurdleApr * days) / 365,
  };
}

// A persistent mispricing is rescanned every few minutes; record why a
// session passed on it once an hour, not every time.
const lastRejection = new Map<string, number>();

export function executeBasket(ctx: EngineCtx, sessionId: bigint, opp: BasketOpportunity): Promise<BasketResult> {
  return sessionLock(sessionId.toString(), () => locked(ctx, sessionId, opp));
}

async function locked(ctx: EngineCtx, sessionId: bigint, { group, kind }: BasketOpportunity): Promise<BasketResult> {
  const s = ctx.conn.db.session.id.find(sessionId);
  if (!s) return { verdict: 'skipped', reasons: ['session missing'] };
  const risk = s.risk as RiskLimits;
  if (!strategyEnabled(risk.strategy, ARB)) return { verdict: 'skipped', reasons: ['session does not run arbitrage'] };
  const legIds = new Set(group.markets.map(m => m.conditionId));
  for (const p of ctx.conn.db.position.sessionId.filter(s.id)) {
    if (!p.closed && legIds.has(p.conditionId)) return { verdict: 'skipped', reasons: ['already holding a market of this event'] };
  }
  for (const o of ctx.conn.db.tradeOrder.sessionId.filter(s.id)) {
    if (o.status === 'open' && legIds.has(o.conditionId)) return { verdict: 'skipped', reasons: ['resting order on a market of this event'] };
  }

  // memory is a hint: the scanner's books found the basket, these size it
  const outcome = kind === 'yes' ? 'YES' : 'NO';
  const venue = venueFor(group.markets[0].conditionId);
  const books = await Promise.all(group.markets.map(m => venue.getBook(m, outcome).catch(() => undefined)));
  const byId = new Map(group.markets.map((m, i) => [m.conditionId, books[i]]));
  const terms = basketTerms(group, kind, m => byId.get(m.conditionId));

  const reasons: Reason[] = [];
  if (books.some(b => !b)) reasons.push(reason('no_book', 'could not fetch every leg'));
  const acct = accountFor(ctx, s, '');
  const committed = openByStrategy(ctx, s.id);
  reasons.push(
    ...preTradeReasons(acct, risk, {
      marketActive: group.markets.every(m => m.active),
      // the oldest leg; a leg without a book is refused above
      priceAgeSec: Math.max(0, ...books.map(b => (b ? (Date.now() - b.tsMs) / 1000 : 0))),
      spread: 0,
      haltAll: haltAll(ctx.conn),
      sessionRunning: s.status === 'running',
      isNewPosition: true,
      budget: { strategy: ARB, caps: s.strategyCaps, openByStrategy: committed },
    })
  );
  if (s.mode !== 'paper') reasons.push(reason('basket_live', 'live multi-leg execution is manual: alert only'));
  if (!config.arb.execute) reasons.push(reason('execution_off', 'MIDAS_ARB_EXECUTE is off'));

  // Caps. The basket shares the session's cash and gross-exposure budget;
  // the per-position limit bounds what a broken structure could cost.
  const perPosition = risk.maxPositionPct * acct.equityUsd;
  const grossBudget = risk.maxGrossExposurePct * acct.equityUsd;
  const room = strategyRoom({ caps: s.strategyCaps, bankrollUsd: acct.equityUsd, openByStrategy: committed, strategy: ARB });
  const share = risk.strategy === ARB ? 1 : config.arb.grossShare;
  let budget = Math.max(0, Math.min(acct.cashUsd, grossBudget - acct.exposureUsd, share * grossBudget - arbExposureUsd(ctx, s.id), room));
  let maxSets = Infinity;
  if (kind === 'yes') budget = Math.min(budget, perPosition);
  else maxSets = perPosition;
  const plan = planBasket({ ...terms, budgetUsd: budget, maxSets, sizeStep: 0.01 });
  if (plan.sets <= 0) reasons.push(reason('sizing', `sizing: ${plan.reason}`));

  const decisionRef = ref('dec');
  const payout = plan.sets > 0 ? plan.sets * plan.payoutPerSet : plan.payoutPerSet;
  const cost = plan.sets > 0 ? plan.costUsd : plan.topCostPerSet;
  // what one guaranteed dollar costs through this basket
  const pricePerDollar = payout > 0 && cost > 0 ? cost / payout : 1;
  const record = (why: Reason[], notes: string[] = []) =>
    ctx.conn.reducers.recordDecision({
      decision: input<DecisionInput>({
        ref: decisionRef,
        sessionId: s.id,
        conditionId: group.markets[0].conditionId,
        signalRef: `arb:${group.venue}:${group.eventId}:${kind}`,
        action: kind === 'yes' ? 'BUY_YES_BASKET' : 'BUY_NO_BASKET',
        strategy: ARB,
        fairProb: 1,
        marketPrice: pricePerDollar,
        edge: 1 - pricePerDollar,
        kellyFraction: 0,
        sizeUsd: plan.costUsd,
        confirmations: 0,
        confidence: 1,
        verdict: why.length === 0 ? 'approved' : 'rejected',
        reasons: [...why.map(r => r.text), ...notes].slice(0, 24),
        status: decisionStatus(why),
        codes: why.map(r => r.code).slice(0, 24),
      }),
    });

  if (reasons.length > 0) {
    const key = `${s.id}:${group.venue}:${group.eventId}:${kind}`;
    if (Date.now() - (lastRejection.get(key) ?? 0) > 3_600_000) {
      lastRejection.set(key, Date.now());
      await record(reasons);
    }
    return { verdict: 'rejected', reasons: reasons.map(r => r.text), plan };
  }

  // legs become ordinary markets: marked, streamed and settled like any other
  await ctx.conn.reducers.upsertMarkets({ markets: group.markets.map(toMarketInput) });
  const rows = group.markets.map(m => ctx.hub.market(m.conditionId));
  if (rows.some(r => !r)) {
    await record([reason('market_missing', 'a leg is missing from the market table')]);
    return { verdict: 'rejected', reasons: ['a leg is missing from the market table'], plan };
  }
  const annual = annualizedReturn(plan.roi, terms.days);
  const summary = `${kind.toUpperCase()} basket × ${plan.sets} sets over ${plan.legs.length} outcomes: $${plan.costUsd.toFixed(2)} buys a guaranteed $${payout.toFixed(2)} (+$${plan.profitUsd.toFixed(2)}, ${(100 * plan.roi).toFixed(2)}% in ~${terms.days.toFixed(0)}d ≈ ${(100 * annual).toFixed(0)}%/yr)`;
  await record([], [summary, `if the structure fails the loss is $${plan.breakLossUsd.toFixed(2)} (per-position limit $${perPosition.toFixed(2)})`]);

  // A leg that fails must not stop the rest: a basket missing one leg is far
  // closer to hedged than one missing most of them. Never retried — a fill
  // whose booking outcome is unknown could be bought twice.
  let short = 0;
  for (const [i, leg] of plan.legs.entries()) {
    let filled = 0;
    try {
      const fill = await execute(ctx, {
        session: s,
        market: rows[i]!,
        outcome,
        side: 'BUY',
        size: leg.shares,
        limitPrice: leg.limitPrice,
        orderType: 'FOK',
        postOnly: false,
        decisionRef,
        levels: books[i]!.asks,
        plan: { strategy: ARB, targetPrice: 0, stopPrice: 0, timeStopMs: 0 },
        note: `arb ${kind} basket · ${group.title.slice(0, 80)}`,
      });
      filled = fill.filled;
    } catch (err) {
      log.error('basket leg failed', { session: s.id, market: leg.id, err: String(err) });
    }
    if (filled < leg.shares - 1e-6) short++;
  }
  const msg = `${s.mode.toUpperCase()} arb ${summary} — ${group.title.slice(0, 90)}`;
  ctx.activity({ sessionId: s.id, level: 'info', kind: 'trade', message: msg, refId: decisionRef });
  await ctx.alerts.send('trade', msg);
  if (short > 0) {
    // should not happen against the simulated book; if it does the basket is not hedged
    const warn = `UNBALANCED basket on "${group.title.slice(0, 80)}": ${short} of ${plan.legs.length} legs filled short — review session "${s.name}"`;
    ctx.activity({ sessionId: s.id, level: 'error', kind: 'risk', message: warn, refId: decisionRef });
    await ctx.alerts.send('risk', warn);
  }
  log.info('basket', { session: s.id, event: group.eventId, kind, sets: plan.sets, cost: plan.costUsd.toFixed(2), profit: plan.profitUsd.toFixed(2) });
  return { verdict: 'approved', reasons: [summary], plan };
}
