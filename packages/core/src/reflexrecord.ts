// The paper record of reflex trades, which are opened on one headline with no
// second confirmation. Real money follows them only once that record is
// positive by itself: the general readiness gate is about the forecasts of the
// swarm and Pro and says nothing about this path.
import { eventDayBootstrap, MIN_DAYS, utcDay } from './cluster';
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
  openedAt: { microsSinceUnixEpoch: bigint };
}

export interface ReflexRecord {
  proven: boolean;
  closed: number;
  open: number;
  /** events and UTC days behind the closed trades */
  closedEvents: number;
  closedDays: number;
  /** events behind all of them */
  events: number;
  pnlUsd: number;
  /** mean PnL per position with its 95% interval, the widest over markets, events and days */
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
 * Positions of one market, one event or one day are resampled together, as in
 * the readiness gate. Closed trades count at what they made and open ones at
 * their mark, so holding on to losers cannot help. A position both paths paid
 * for is evidence about neither.
 */
export function reflexRecord(positions: Iterable<ReflexPosition>): ReflexRecord {
  const ps = [...positions].filter(p => p.mode === 'paper' && p.strategy === 'reaction' && p.origin === 'reflex');
  const eventOf = (p: ReflexPosition) => p.eventId || p.conditionId;
  const dayOf = (p: ReflexPosition) => utcDay(Number(p.openedAt.microsSinceUnixEpoch / 1000n));
  const rows = ps.map(p => ({ market: p.conditionId, event: eventOf(p), day: dayOf(p), value: p.realizedPnlUsd + (p.closed ? 0 : p.shares * p.markPrice - p.costUsd) }));
  const ci = eventDayBootstrap(rows);
  // as in the readiness gate: marks alone cannot carry a record whose closed trades lost
  const closedCi = eventDayBootstrap(rows.filter((_, i) => ps[i].closed));
  const closed = ps.filter(p => p.closed);
  const closedEvents = new Set(closed.map(eventOf)).size;
  const closedDays = new Set(closed.map(dayOf)).size;
  const reasons: string[] = [];
  if (closed.length < MIN_CLOSED) reasons.push(`${closed.length}/${MIN_CLOSED} closed paper reflex trades`);
  if (closedEvents < MIN_EVENTS) reasons.push(`${closedEvents}/${MIN_EVENTS} traded events`);
  if (closedDays < MIN_DAYS) reasons.push(`${closedDays}/${MIN_DAYS} trading days`);
  if (!(closedCi.low > 0)) reasons.push('95% interval of closed paper PnL is not above zero');
  if (!(ci.low > 0)) reasons.push('95% interval of paper PnL with open positions is not above zero');
  return {
    proven: reasons.length === 0,
    closed: closed.length,
    open: ps.length - closed.length,
    closedEvents,
    closedDays,
    events: ci.events,
    pnlUsd: rows.reduce((s, r) => s + r.value, 0),
    meanUsd: ci.mean,
    lowUsd: ci.low,
    highUsd: ci.high,
    reasons,
  };
}
