// The paper record of reflex trades, which are opened on one headline with no
// second confirmation. Real money follows them only once that record is
// positive by itself: the general readiness gate is about the forecasts of the
// swarm and Pro and says nothing about this path.
import { clusterBootstrap } from './backtest';
import { DEFAULT_READINESS_RULES } from './readiness';

export interface ReflexPosition {
  mode: string;
  strategy: string;
  /** 'reflex' | 'signal' | 'mixed' (both paths bought) | '' (not recorded) */
  origin: string;
  conditionId: string;
  eventId: string;
  closed: boolean;
  realizedPnlUsd: number;
  shares: number;
  markPrice: number;
  costUsd: number;
}

export interface ReflexRecord {
  proven: boolean;
  closed: number;
  open: number;
  /** events behind the closed trades */
  closedEvents: number;
  /** events behind all of them: the n of the interval */
  events: number;
  pnlUsd: number;
  /** mean PnL per event with its 95% interval */
  meanUsd: number;
  lowUsd: number;
  highUsd: number;
  reasons: string[];
}

/**
 * The minimums of the readiness gate: fewer than 20 clusters make a percentile
 * bootstrap too narrow, and this record decides about the same money.
 */
const MIN_CLOSED = DEFAULT_READINESS_RULES.minTrades;
const MIN_EVENTS = DEFAULT_READINESS_RULES.minTradedMarkets;

/**
 * One observation per event, since its markets resolve together. Closed trades
 * count at what they made and open ones at their mark, so holding on to losers
 * cannot help. A position both paths paid for is evidence about neither.
 */
export function reflexRecord(positions: Iterable<ReflexPosition>): ReflexRecord {
  const ps = [...positions].filter(p => p.mode === 'paper' && p.strategy === 'reaction' && p.origin === 'reflex');
  const eventOf = (p: ReflexPosition) => p.eventId || p.conditionId;
  const byEvent = new Map<string, number>();
  for (const p of ps) {
    const pnl = p.realizedPnlUsd + (p.closed ? 0 : p.shares * p.markPrice - p.costUsd);
    byEvent.set(eventOf(p), (byEvent.get(eventOf(p)) ?? 0) + pnl);
  }
  const ci = clusterBootstrap([...byEvent].map(([cluster, value]) => ({ cluster, value })));
  const closed = ps.filter(p => p.closed);
  const closedEvents = new Set(closed.map(eventOf)).size;
  const reasons: string[] = [];
  if (closed.length < MIN_CLOSED) reasons.push(`${closed.length}/${MIN_CLOSED} closed paper reflex trades`);
  if (closedEvents < MIN_EVENTS) reasons.push(`${closedEvents}/${MIN_EVENTS} traded events`);
  if (!(ci.low > 0)) reasons.push('95% interval of paper PnL per event is not above zero');
  return {
    proven: reasons.length === 0,
    closed: closed.length,
    open: ps.length - closed.length,
    closedEvents,
    events: ci.clusters,
    pnlUsd: [...byEvent.values()].reduce((a, b) => a + b, 0),
    meanUsd: ci.mean,
    lowUsd: ci.low,
    highUsd: ci.high,
    reasons,
  };
}
