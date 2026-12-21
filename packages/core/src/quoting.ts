// The shadow book's arithmetic: what reward quotes would have earned if they
// had been resting for real.
//
// The reward estimate alone always looks like free money. What it leaves out
// is who trades with a resting quote and why, so this module puts the two on
// one ledger: rewards sampled each minute, fills taken from the trade tape,
// and the inventory those fills leave behind, marked where it could be sold.
//
// Everything here is a function of quotes, prints and prices passed in. No
// result from it is a trade: nothing in this file, or in the task that calls
// it, can place an order.
import { fillRestingBuy } from './makerfill';
import { mulberry32 } from './rng';

export type Outcome = 'YES' | 'NO';

export interface QuotePolicy {
  id: string;
  /** distance from the midpoint as a fraction of the reward band */
  distanceFrac: number;
  /** how much further out the side that grows the position is quoted */
  inventorySkew: number;
  /** take quotes down after news or while the price is moving */
  pull: boolean;
}

/**
 * Four policies, each one change away from the one before it, so a difference
 * in results has one explanation. An id names a fixed rule: change the rule,
 * change the id, or old and new results mix.
 */
export const QUOTE_POLICIES: QuotePolicy[] = [
  { id: 'edge-a', distanceFrac: 0.9, inventorySkew: 0, pull: false },
  { id: 'half-a', distanceFrac: 0.5, inventorySkew: 0, pull: false },
  { id: 'skew-a', distanceFrac: 0.5, inventorySkew: 1, pull: false },
  { id: 'pull-a', distanceFrac: 0.5, inventorySkew: 1, pull: true },
];

/** A trade in terms of the YES token, whichever token it was made in. */
export interface YesPrint {
  tMs: number;
  price: number;
  size: number;
  takerSide: 'BUY' | 'SELL';
}

const flip = (s: 'BUY' | 'SELL') => (s === 'BUY' ? ('SELL' as const) : ('BUY' as const));

/** One book serves both tokens: buying NO at p is selling YES at 1 − p. */
export function toYesPrint(token: Outcome, t: YesPrint): YesPrint {
  return token === 'YES' ? t : { ...t, price: 1 - t.price, takerSide: flip(t.takerSide) };
}

export interface RestingQuote {
  ref: string;
  outcome: Outcome;
  price: number;
  size: number;
  filledShares: number;
  queueAhead: number;
  placedMs: number;
}

export interface QuoteProgress {
  ref: string;
  filledShares: number;
  queueAhead: number;
  /** when this batch of prints first filled it */
  firstFillMs?: number;
}

/**
 * Runs the tape past resting quotes. A quote sees only prints after it was
 * placed and up to `untilMs`, the moment a policy would have taken it down.
 */
export function replayQuotes(quotes: RestingQuote[], prints: YesPrint[], untilMs = Infinity): QuoteProgress[] {
  const tape = [...prints].sort((a, b) => a.tMs - b.tMs);
  return quotes.map(q => {
    let filled = q.filledShares;
    let queueAhead = q.queueAhead;
    let firstFillMs: number | undefined;
    for (const t of tape) {
      if (t.tMs <= q.placedMs) continue;
      if (t.tMs > untilMs) break;
      const print = q.outcome === 'YES' ? t : { price: 1 - t.price, size: t.size, takerSide: flip(t.takerSide) };
      const r = fillRestingBuy({ price: q.price, remaining: q.size - filled, queueAhead }, print);
      queueAhead = r.queueAhead;
      if (r.fill > 0) {
        filled += r.fill;
        firstFillMs ??= t.tMs;
      }
    }
    return { ref: q.ref, filledShares: Math.min(q.size, filled), queueAhead, firstFillMs };
  });
}

export interface PricePoint {
  tMs: number;
  p: number;
}

/** First moment after `fromMs` at which the price has covered `move` within the last `windowMs`. */
export function fastMove(points: PricePoint[], fromMs: number, windowMs: number, move: number): number | undefined {
  let start = 0;
  for (let i = 0; i < points.length; i++) {
    while (points[start].tMs < points[i].tMs - windowMs) start++;
    if (points[i].tMs <= fromMs) continue;
    let lo = Infinity;
    let hi = -Infinity;
    // the price in force when the window opened counts too
    for (let j = Math.max(0, start - 1); j <= i; j++) {
      lo = Math.min(lo, points[j].p);
      hi = Math.max(hi, points[j].p);
    }
    if (hi - lo >= move - 1e-9) return points[i].tMs;
  }
  return undefined;
}

export interface ShadowPosition {
  /** YES minus NO */
  net: number;
  /** what the net position cost, USD */
  basisUsd: number;
  /** profit already locked in by YES + NO pairs, which redeem for $1 */
  realizedUsd: number;
}

export const FLAT: ShadowPosition = { net: 0, basisUsd: 0, realizedUsd: 0 };

export interface ShadowFill {
  outcome: Outcome;
  price: number;
  shares: number;
}

/** Buying the other side closes the position: each pair is worth exactly $1. */
export function applyFill(pos: ShadowPosition, f: ShadowFill): ShadowPosition {
  if (!(f.shares > 0)) return pos;
  const dir = f.outcome === 'YES' ? 1 : -1;
  const held = Math.abs(pos.net);
  const pairs = pos.net * dir < 0 ? Math.min(held, f.shares) : 0;
  const pairedBasis = pairs > 0 ? pos.basisUsd * (pairs / held) : 0;
  const net = pos.net + dir * f.shares;
  return {
    net: Math.abs(net) < 1e-9 ? 0 : net,
    basisUsd: pos.basisUsd - pairedBasis + (f.shares - pairs) * f.price,
    realizedUsd: pos.realizedUsd + pairs * (1 - f.price) - pairedBasis,
  };
}

/** What selling the net position into the bid would add or lose against its cost. */
export function markAtBid(pos: ShadowPosition, yesBid: number, yesAsk: number): number {
  if (pos.net === 0) return 0;
  return Math.abs(pos.net) * (pos.net > 0 ? yesBid : 1 - yesAsk) - pos.basisUsd;
}

export interface FilledQuote extends ShadowFill {
  utcDay: number;
}

export interface DayClose {
  utcDay: number;
  inventoryShares: number;
}

/**
 * The position today, rebuilt from stored quotes and day rows alone, so any
 * process can pick the book up. `realizedUsd` is today's only, so day rows can
 * be added up; cost carries over, so the mark is always against what was paid.
 */
export function rebuildPosition(fills: FilledQuote[], closes: DayClose[], today: number): ShadowPosition {
  let pos: ShadowPosition = FLAT;
  for (const d of [...new Set(fills.map(f => f.utcDay))].filter(d => d < today).sort((x, y) => x - y)) {
    for (const f of fills) if (f.utcDay === d) pos = applyFill(pos, f);
    // a day that closed flat while its fills say otherwise was settled by resolution
    if (closes.some(c => c.utcDay === d && c.inventoryShares === 0)) pos = FLAT;
  }
  // held over days without fills, settled on one of them
  const lastFill = Math.max(-1, ...fills.filter(f => f.utcDay < today).map(f => f.utcDay));
  if (closes.some(c => c.utcDay > lastFill && c.utcDay < today && c.inventoryShares === 0)) pos = FLAT;
  pos = { ...pos, realizedUsd: 0 };
  for (const f of fills) if (f.utcDay === today) pos = applyFill(pos, f);
  return pos;
}

export interface ShadowDay {
  utcDay: number;
  policy: string;
  conditionId: string;
  rewardUsd: number;
  fillPnlUsd: number;
  inventoryMarkUsd: number;
  minutesQuoted: number;
}

export interface PolicyResult {
  policy: string;
  /** distinct (market, day) rows */
  marketDays: number;
  markets: number;
  /** quoted time in days; partial days make this smaller than marketDays */
  daysQuoted: number;
  rewardUsd: number;
  fillPnlUsd: number;
  inventoryMarkUsd: number;
  /** rewards + fill PnL of every day + each market's last inventory mark */
  netUsd: number;
  netPerMarketDay: number;
  /** 95% interval of that, resampling whole markets; absent below MIN_MARKETS, where it would only look precise */
  low?: number;
  high?: number;
}

const MIN_MARKETS = 5;

/** Shadow results per policy. Hypothetical income: never add it to a paper or live record. */
export function summarizeShadow(rows: ShadowDay[], resamples = 2000, seed = 7): PolicyResult[] {
  const byPolicy = new Map<string, ShadowDay[]>();
  for (const r of rows) byPolicy.set(r.policy, [...(byPolicy.get(r.policy) ?? []), r]);
  const sum = (xs: ShadowDay[], f: (r: ShadowDay) => number) => xs.reduce((a, r) => a + f(r), 0);
  return [...byPolicy].sort(([a], [b]) => (a < b ? -1 : 1)).map(([policy, rs]) => {
    const markets = new Map<string, { flow: number; mark: number; day: number; n: number }>();
    for (const r of rs) {
      const e = markets.get(r.conditionId) ?? { flow: 0, mark: 0, day: -1, n: 0 };
      // rewards and fills add up; the mark is a level, so only the last one counts
      const last = r.utcDay > e.day;
      markets.set(r.conditionId, { flow: e.flow + r.rewardUsd + r.fillPnlUsd, mark: last ? r.inventoryMarkUsd : e.mark, day: last ? r.utcDay : e.day, n: e.n + 1 });
    }
    const cl = [...markets.values()];
    const rng = mulberry32(seed);
    const means: number[] = [];
    for (let b = 0; b < resamples; b++) {
      let s = 0;
      let n = 0;
      for (let i = 0; i < cl.length; i++) {
        const c = cl[Math.floor(rng() * cl.length)];
        s += c.flow + c.mark;
        n += c.n;
      }
      means.push(s / n);
    }
    means.sort((a, b) => a - b);
    const inventoryMarkUsd = cl.reduce((a, c) => a + c.mark, 0);
    const netUsd = cl.reduce((a, c) => a + c.flow + c.mark, 0);
    return {
      policy,
      marketDays: rs.length,
      markets: cl.length,
      daysQuoted: sum(rs, r => r.minutesQuoted) / 1440,
      rewardUsd: sum(rs, r => r.rewardUsd),
      fillPnlUsd: sum(rs, r => r.fillPnlUsd),
      inventoryMarkUsd,
      netUsd,
      netPerMarketDay: netUsd / rs.length,
      low: cl.length < MIN_MARKETS ? undefined : means[Math.floor(0.025 * resamples)],
      high: cl.length < MIN_MARKETS ? undefined : means[Math.min(resamples - 1, Math.floor(0.975 * resamples))],
    };
  });
}
