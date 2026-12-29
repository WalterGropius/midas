// What every trade the decision plane looked at would have returned, taken or
// not. Scored once per decision, from prices recorded after it: a reaction
// trade follows its plan along the minute path, a value trade waits for the
// resolution. The numbers are hypothetical and judge the gates
// (core/counterfactual.ts); they never enter a result and change no gate.
import { askFor, hypotheticalReturn, planExit, type Bar } from '@midas/core';
import type { Decision, DecisionScoreInput, Market } from '@midas/stdb-bindings/types';
import type { EngineCtx } from '../ctx';
import type { Handler } from '../ledger/types';
import { logger } from '../log';
import { msFromTs } from '../util/time';
import { venueFor } from '../venues';

const log = logger('decision-score');

const DAY_MS = 86_400_000;
/** the venue's price history runs under a minute behind (measured 2026-12-29), but its answers are cached for five */
const SETTLE_MS = 10 * 60_000;
/** Minute prices expire (venue: 7 days). A path still missing after this stays unscored. */
const GIVE_UP_MS = 3 * DAY_MS;
/** markets whose history is fetched in one run; the rest wait for the next */
const MAX_LOOKUPS = 40;

/** Decisions whose fetched history has a hole: the past will not change, so they are not asked about again. */
const hopeless = new Set<string>();

interface Case {
  d: Decision;
  m: Market;
  side: 'YES' | 'NO';
  entryAsk: number;
  fromMs: number;
}

/** The market and entry price of a decision that can be scored at all: one with a candidate and the book it was made on. */
function caseOf(ctx: EngineCtx, d: Decision): Case | undefined {
  const side = d.action === 'BUY_YES' ? 'YES' : d.action === 'BUY_NO' ? 'NO' : undefined;
  if (!side || (d.strategy !== 'reaction' && d.strategy !== 'value')) return undefined;
  const entryAsk = askFor(side, d.bestBid, d.bestAsk);
  const m = ctx.hub.market(d.conditionId);
  return m && entryAsk !== undefined ? { d, m, side, entryAsk, fromMs: msFromTs(d.createdAt) } : undefined;
}

function scoreRow({ d, m, side, entryAsk }: Case, out: { exitPrice: number } | { resolvedValue: number }): DecisionScoreInput {
  const resolved = 'resolvedValue' in out;
  const r = hypotheticalReturn({ side, entryAsk, feeRate: m.feeRate, ...out });
  return { decisionRef: d.ref, horizon: resolved ? 'resolution' : 'time', entryPrice: entryAsk, exitPrice: r.exitPrice, feeUsdPerShare: r.feePerShare, returnPerUsd: r.returnPerUsd, resolved };
}

const payoutOf = (m: Market) => (m.resolved ? m.outcomeYes : undefined);
const deadlineOf = ({ d, fromMs }: Case) => (d.timeStopMicros > 0n ? Number(d.timeStopMicros / 1000n) : fromMs + DAY_MS);

const follow = (c: Case, bars: Bar[]) =>
  planExit({ side: c.side, targetPrice: c.d.targetPrice, stopPrice: c.d.stopPrice, halfSpread: Math.max(0, c.d.bestAsk - c.d.bestBid) / 2, fromMs: c.fromMs, deadlineMs: deadlineOf(c), bars });

/** Minute prices since `sinceMs` from the venue, for stretches the engine did not watch. */
async function history(ctx: EngineCtx, conditionId: string, sinceMs: number, nowMs: number): Promise<Bar[]> {
  const vm = ctx.hub.venueMarket(conditionId);
  if (!vm) return [];
  const h = await venueFor(conditionId).priceHistory(vm, { minutes: Math.ceil((nowMs - sinceMs) / 60_000) + 1, fidelityMin: 1 });
  return h.map(x => ({ tsMs: x.tMs, close: x.p }));
}

export const scoreDecisions: Handler = async ctx => {
  const now = Date.now();
  const scores: DecisionScoreInput[] = [];
  /** reaction cases whose stored bars do not reach their exit, by market */
  const missing = new Map<string, Case[]>();

  for (const d of ctx.conn.db.decision.iter()) {
    if (hopeless.has(d.ref) || ctx.conn.db.decisionScore.decisionRef.find(d.ref)) continue;
    const c = caseOf(ctx, d);
    if (!c) continue;
    if (d.strategy === 'value') {
      const resolvedValue = payoutOf(c.m);
      if (resolvedValue !== undefined) scores.push(scoreRow(c, { resolvedValue }));
      continue;
    }
    const age = now - deadlineOf(c);
    if (age < SETTLE_MS || age > GIVE_UP_MS) continue;
    const x = follow(c, ctx.hub.bars1m(d.conditionId, c.fromMs));
    if (x.exited) scores.push(scoreRow(c, { exitPrice: x.bid }));
    else missing.set(d.conditionId, [...(missing.get(d.conditionId) ?? []), c]);
  }

  for (const [conditionId, cases] of [...missing].slice(0, MAX_LOOKUPS)) {
    try {
      const bars = await history(ctx, conditionId, Math.min(...cases.map(c => c.fromMs)), now);
      for (const c of cases) {
        const x = follow(c, bars);
        const resolvedValue = payoutOf(c.m);
        if (x.exited) scores.push(scoreRow(c, { exitPrice: x.bid }));
        // prices without a hole that stop early: trading ended with the plan still open
        else if (!x.gap && x.lastMs > c.fromMs && resolvedValue !== undefined) scores.push(scoreRow(c, { resolvedValue }));
        // closed but not resolved yet can still be scored; anything else cannot
        else if (x.gap || c.m.active || c.m.resolved) hopeless.add(c.d.ref);
      }
    } catch (err) {
      log.warn('price history unavailable', { market: conditionId.slice(0, 10), err: String(err) });
    }
  }
  for (let i = 0; i < scores.length; i += 200) await ctx.conn.reducers.recordDecisionScores({ scores: scores.slice(i, i + 200) });
  return { result: { scored: scores.length, marketsLookedUp: Math.min(missing.size, MAX_LOOKUPS) } };
};
