// A session's account as the risk gates see it, and the lock that makes that
// view trustworthy: sizing reads cash and exposure, so everything that sizes
// against one session (signal decisions, arbitrage baskets) runs one at a
// time and sees the fills booked by whatever ran before it.
import type { AccountState } from '@midas/core';
import type { Session } from '@midas/stdb-bindings/types';
import type { EngineCtx } from '../ctx';
import { keyedMutex } from '../util/async';

/** Strategy id of basket legs (see trade/basket.ts). */
export const ARB = 'arb';

export const sessionLock = keyedMutex();

/** Does the session's strategy setting include this playbook? 'both' means every playbook. */
export function strategyEnabled(setting: string, id: string): boolean {
  return setting === id || setting === 'both';
}

export function accountFor(ctx: EngineCtx, s: Session, conditionId: string): AccountState {
  let exposure = 0;
  let inMarket = 0;
  let open = 0;
  // a basket is one hedged bet however many legs it has
  const baskets = new Set<string>();
  for (const p of ctx.conn.db.position.sessionId.filter(s.id)) {
    if (p.closed) continue;
    if (p.strategy === ARB) baskets.add(ctx.hub.market(p.conditionId)?.eventId || p.conditionId);
    else open++;
    const v = p.shares * p.markPrice;
    exposure += v;
    if (p.conditionId === conditionId) inMarket += v;
  }
  return {
    equityUsd: s.equityUsd,
    cashUsd: s.cashUsd,
    peakEquityUsd: s.peakEquityUsd,
    dayStartEquityUsd: s.dayStartEquityUsd,
    exposureUsd: exposure,
    openPositions: open + baskets.size,
    exposureInMarketUsd: inMarket,
  };
}

/** Market value the session already has in basket legs. */
export function arbExposureUsd(ctx: EngineCtx, sessionId: bigint): number {
  let v = 0;
  for (const p of ctx.conn.db.position.sessionId.filter(sessionId)) if (!p.closed && p.strategy === ARB) v += p.shares * p.markPrice;
  return v;
}
