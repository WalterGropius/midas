// The execution journal: what was planned against what was filled.
//
// Three costs that a PnL figure hides. How far fills land from the price a
// trade was decided on, how far past their stop the stops really fill, and
// what the price does right after a resting order was hit. The last one also
// checks the paper simulator: if paper maker fills were not picked off now and
// then, the paper record would flatter the readiness gate.
import { clusterBootstrap, type Interval } from './backtest';
import { markout } from './makerfill';
import type { Bar } from './reaction';

/** Why a position was sold. Carry's early exits are 'invalidated'; 'manual' is a stopped or killed session. */
export type ExitReason = 'target' | 'stop' | 'time' | 'reflex' | 'invalidated' | 'resolution' | 'manual';

type Stamp = { microsSinceUnixEpoch: bigint };
const ms = (t: Stamp) => Number(t.microsSinceUnixEpoch / 1000n);

/** The part of a `trade_order` row that is needed here. */
export interface JournalOrder {
  ref: string;
  sessionId: bigint;
  conditionId: string;
  outcome: string;
  side: string;
  /** the limit */
  price: number;
  status: string;
  mode: string;
  filledSize: number;
  avgFillPrice: number;
  feeUsd: number;
  strategy: string;
  stopPrice: number;
  /** 0 = not recorded */
  refPrice: number;
  exitReason: string;
  createdAt: Stamp;
  updatedAt: Stamp;
}

export interface JournalPosition {
  sessionId: bigint;
  conditionId: string;
  outcome: string;
  shares: number;
  mode: string;
  strategy: string;
  closed: boolean;
  realizedPnlUsd: number;
  eventId: string;
  openedAt: Stamp;
  updatedAt: Stamp;
}

export interface JournalFill {
  orderRef: string;
  shares: number;
  price: number;
  bookedAt: Stamp;
}

/** What a BUY cost beyond the offer it was decided on; negative = filled better. */
export function entryShortfall(o: Pick<JournalOrder, 'avgFillPrice' | 'refPrice' | 'filledSize' | 'feeUsd'>): { points: number; slippageUsd: number; totalUsd: number } {
  const points = o.avgFillPrice - o.refPrice;
  const slippageUsd = points * o.filledSize;
  return { points, slippageUsd, totalUsd: slippageUsd + o.feeUsd };
}

/** How far under its stop a stop exit was filled, in price; negative = above it. */
export function stopGap(o: Pick<JournalOrder, 'avgFillPrice' | 'stopPrice'>): number {
  return o.stopPrice - o.avgFillPrice;
}

/** A price older than this at the horizon says nothing about the horizon. */
const MID_MAX_AGE_MS = 5 * 60_000;

/**
 * What a bought share was worth some minutes after its fill, against the price
 * paid: negative = the market moved against us. `bars` are YES mids, ascending,
 * stamped at the start of the minute they close; undefined where the horizon
 * has not passed or no recent price is known.
 */
export function fillMarkouts(fill: { outcome: string; price: number; atMs: number }, bars: Bar[], nowMs: number, horizonsMin: readonly number[] = [5, 60]): (number | undefined)[] {
  return horizonsMin.map(h => {
    const end = fill.atMs + h * 60_000;
    if (nowMs < end) return undefined;
    const known = bars.filter(b => b.tsMs >= fill.atMs && b.tsMs + 60_000 <= end);
    const bar = known[known.length - 1];
    if (!bar || end - bar.tsMs > MID_MAX_AGE_MS) return undefined;
    return markout(fill.price, 'BUY', fill.outcome === 'YES' ? bar.close : 1 - bar.close);
  });
}

/** A BUY whose limit was under the offer can only have been filled by someone selling to it. */
export const wasResting = (o: Pick<JournalOrder, 'side' | 'price' | 'refPrice'>) => o.side === 'BUY' && o.refPrice > 0 && o.price < o.refPrice - 1e-9;

export interface ExecutionRow {
  mode: string;
  strategy: string;
  /** filled entries with a known decision price */
  entries: number;
  meanShortfall: number;
  p90Shortfall: number;
  slippageUsd: number;
  feesUsd: number;
  stops: number;
  /** absent without a stop exit */
  meanStopGap?: number;
  worstStopGap?: number;
  makerFills: number;
  /** by market event; absent until a fill has a price that much later */
  markoutShort?: Interval;
  markoutLong?: Interval;
}

const UNRECORDED = 'not recorded';
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const placeOf = (r: { sessionId: bigint; conditionId: string; outcome: string }) => `${r.sessionId}|${r.conditionId}|${r.outcome}`;

function group<T>(rows: Iterable<T>, key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const g = out.get(k);
    if (g) g.push(r);
    else out.set(k, [r]);
  }
  return out;
}

/** Orders planned against filled, per mode and strategy. `barsOf` is asked only for markets with maker fills. */
export function executionRows(d: { orders: Iterable<JournalOrder>; positions: Iterable<JournalPosition>; venueFills?: Iterable<JournalFill>; barsOf: (conditionId: string) => Bar[]; nowMs: number }): ExecutionRow[] {
  const positions = [...d.positions];
  const held = group(positions, placeOf);
  const eventOf = new Map(positions.map(p => [p.conditionId, p.eventId]));
  const venue = group(d.venueFills ?? [], f => f.orderRef);
  const orders = [...d.orders].filter(o => o.filledSize > 0 && o.refPrice > 0);

  /** Live fills carry their own time. On paper the position it opened dates the first one, and a completed order its last. */
  const fillsOf = (o: JournalOrder): { price: number; atMs: number }[] => {
    const booked = venue.get(o.ref);
    if (booked) return booked.map(f => ({ price: f.price, atMs: ms(f.bookedAt) }));
    const opened = (held.get(placeOf(o)) ?? []).map(p => ms(p.openedAt)).find(t => t >= ms(o.createdAt) && t <= ms(o.updatedAt));
    const atMs = opened ?? (o.status === 'filled' ? ms(o.updatedAt) : undefined);
    return atMs === undefined ? [] : [{ price: o.avgFillPrice, atMs }];
  };

  return [...group(orders, o => `${o.mode}\n${o.strategy || UNRECORDED}`)]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, os]) => {
      const entries = os.filter(o => o.side === 'BUY');
      const shortfalls = entries.map(entryShortfall);
      const points = shortfalls.map(s => s.points).sort((a, b) => a - b);
      const gaps = os.filter(o => o.exitReason === 'stop' && o.stopPrice > 0).map(stopGap);
      const maker = entries.filter(wasResting).flatMap(o => fillsOf(o).map(f => ({ cluster: eventOf.get(o.conditionId) || o.conditionId, marks: fillMarkouts({ outcome: o.outcome, ...f }, d.barsOf(o.conditionId), d.nowMs) })));
      const interval = (i: number) => {
        const seen = maker.flatMap(m => (m.marks[i] === undefined ? [] : [{ cluster: m.cluster, value: m.marks[i]! }]));
        return seen.length ? clusterBootstrap(seen) : undefined;
      };
      return {
        mode: os[0].mode,
        strategy: os[0].strategy || UNRECORDED,
        entries: entries.length,
        meanShortfall: points.length ? sum(points) / points.length : 0,
        p90Shortfall: points.length ? points[Math.min(points.length - 1, Math.floor(0.9 * points.length))] : 0,
        slippageUsd: sum(shortfalls.map(s => s.slippageUsd)),
        feesUsd: sum(entries.map(o => o.feeUsd)),
        stops: gaps.length,
        meanStopGap: gaps.length ? sum(gaps) / gaps.length : undefined,
        worstStopGap: gaps.length ? Math.max(...gaps) : undefined,
        makerFills: maker.length,
        markoutShort: interval(0),
        markoutLong: interval(1),
      };
    });
}

export interface ExitRow {
  mode: string;
  strategy: string;
  /** an ExitReason, or 'not recorded' */
  reason: string;
  closed: number;
  wins: number;
  realizedUsd: number;
}

/**
 * Closed positions by what closed them: the last sale. A settlement books its
 * fill without an order, so it shows as shares that were bought and never sold.
 */
export function exitRows(orders: Iterable<JournalOrder>, positions: Iterable<JournalPosition>): ExitRow[] {
  const byPlace = group([...orders].filter(o => o.filledSize > 0), placeOf);
  const closed: { p: JournalPosition; reason: string }[] = [];
  for (const [place, ps] of group(positions, placeOf)) {
    const os = byPlace.get(place) ?? [];
    const unsold = sum(os.map(o => (o.side === 'BUY' ? o.filledSize : -o.filledSize))) - sum(ps.map(p => p.shares));
    const done = ps.filter(p => p.closed).sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt));
    done.forEach((p, i) => {
      // a market settles once, so only the last position in it can have been settled
      const settled = i === 0 && unsold > 1e-4;
      const sale = os
        .filter(o => o.side === 'SELL' && ms(o.createdAt) >= ms(p.openedAt) && ms(o.createdAt) <= ms(p.updatedAt))
        .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))[0];
      closed.push({ p, reason: settled ? 'resolution' : sale?.exitReason || UNRECORDED });
    });
  }
  return [...group(closed, c => `${c.p.mode}\n${c.p.strategy}\n${c.reason}`)]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, cs]) => ({
      mode: cs[0].p.mode,
      strategy: cs[0].p.strategy,
      reason: cs[0].reason,
      closed: cs.length,
      wins: cs.filter(c => c.p.realizedPnlUsd > 0).length,
      realizedUsd: sum(cs.map(c => c.p.realizedPnlUsd)),
    }));
}
