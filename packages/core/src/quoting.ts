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
import type { BookLevel } from './kelly';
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

/** The YES book at one moment, best first. */
export interface BookMoment {
  tMs: number;
  bids: BookLevel[];
  asks: BookLevel[];
}

/**
 * Size that stood at or through our price while the quote rested. Had the
 * quote been real, that size would have traded with it instead of coming to
 * rest, and no print shows it. These are the fills where the market moved
 * through us, so leaving them out flatters every policy. The same offer
 * appears in many moments, so the largest counts, once.
 */
function crossing(q: RestingQuote, books: BookMoment[], untilMs: number): { size: number; firstMs?: number } {
  let size = 0;
  let firstMs: number | undefined;
  for (const b of books) {
    if (b.tMs <= q.placedMs || b.tMs > untilMs) continue;
    // a bid on NO at p is an offer of YES at 1 − p
    const through = q.outcome === 'YES' ? b.asks.filter(l => l.price <= q.price + 1e-9) : b.bids.filter(l => l.price >= 1 - q.price - 1e-9);
    const here = through.reduce((a, l) => a + l.size, 0);
    if (here > 0) firstMs = Math.min(firstMs ?? Infinity, b.tMs);
    size = Math.max(size, here);
  }
  return { size, firstMs };
}

/**
 * Runs the tape and the book past resting quotes. A quote fills from prints
 * that get through its queue and from offers that cross it; a price that only
 * touches it fills nothing. It sees what came after it was placed and up to
 * `untilMs`, the moment a policy would have taken it down.
 */
export function replayQuotes(quotes: RestingQuote[], prints: YesPrint[], untilMs = Infinity, books: BookMoment[] = []): QuoteProgress[] {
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
    const cross = crossing(q, books, untilMs);
    if (cross.size > 0) {
      queueAhead = 0;
      if (filled < q.size) firstFillMs = Math.min(firstFillMs ?? Infinity, cross.firstMs!);
      filled += cross.size;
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

/** What selling the net position into the bid would add or lose against its cost, after the taker fee of doing so. */
export function markAtBid(pos: ShadowPosition, yesBid: number, yesAsk: number, feeRate: number): number {
  if (pos.net === 0) return 0;
  const p = pos.net > 0 ? yesBid : 1 - yesAsk;
  return Math.abs(pos.net) * (p - feeRate * p * (1 - p)) - pos.basisUsd;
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

/**
 * 'insufficient data' until there is enough to judge; then by the interval:
 * wholly above zero, wholly below it, or neither.
 */
export type ShadowVerdict = 'insufficient data' | 'edge' | 'loses' | 'no edge shown';

/**
 * What a verdict needs. 250 market-days is a month of the default book; the
 * clusters are the number the readiness gate asks for in traded markets.
 */
export const SHADOW_RULES = { minMarketDays: 250, minEvents: 20, minDays: 20 };

export interface PolicyResult {
  policy: string;
  verdict: ShadowVerdict;
  /** time in the book summed over markets, in days: one hour on 8 markets is a third of a market-day */
  marketDays: number;
  markets: number;
  events: number;
  /** distinct UTC days */
  days: number;
  rewardUsd: number;
  fillPnlUsd: number;
  inventoryMarkUsd: number;
  /** rewards + fill PnL of every day + each market's last inventory mark */
  netUsd: number;
  /** with its 95% interval; absent with insufficient data, where scaling an hour up to a day would invent the other 23 */
  netPerMarketDay?: number;
  low?: number;
  high?: number;
}

interface NetRow {
  conditionId: string;
  event: string;
  utcDay: number;
  net: number;
  days: number;
}

/** 95% interval of net per market-day when whole clusters are resampled. */
function rateInterval(rows: NetRow[], cluster: (r: NetRow) => string | number, resamples: number, seed: number): [number, number] {
  const by = new Map<string | number, { net: number; days: number }>();
  for (const r of rows) {
    const c = by.get(cluster(r)) ?? { net: 0, days: 0 };
    by.set(cluster(r), { net: c.net + r.net, days: c.days + r.days });
  }
  const cs = [...by.values()];
  const rng = mulberry32(seed);
  const rates: number[] = [];
  for (let b = 0; b < resamples; b++) {
    let net = 0;
    let days = 0;
    for (let i = 0; i < cs.length; i++) {
      const c = cs[Math.floor(rng() * cs.length)];
      net += c.net;
      days += c.days;
    }
    if (days > 0) rates.push(net / days);
  }
  rates.sort((a, b) => a - b);
  const q = (p: number) => rates[Math.min(rates.length - 1, Math.floor(p * rates.length))] ?? NaN;
  return [q(0.025), q(0.975)];
}

/**
 * Shadow results per policy. Hypothetical income: never add it to a paper or
 * live record.
 *
 * Time counts for every policy while any policy quoted a market, so one that
 * stands aside pays for the rewards it gives up. Markets of one event move
 * together, as do all markets on one day, so the interval is the wider of
 * resampling events and resampling days. A market whose event is unknown
 * counts as its own.
 */
export function summarizeShadow(rows: ShadowDay[], eventOf: (conditionId: string) => string | undefined = () => undefined, resamples = 2000, seed = 7): PolicyResult[] {
  const observed = new Map<string, { conditionId: string; utcDay: number; minutes: number }>();
  const byPolicy = new Map<string, ShadowDay[]>();
  for (const r of rows) {
    byPolicy.set(r.policy, [...(byPolicy.get(r.policy) ?? []), r]);
    const k = `${r.utcDay}:${r.conditionId}`;
    observed.set(k, { conditionId: r.conditionId, utcDay: r.utcDay, minutes: Math.max(observed.get(k)?.minutes ?? 0, r.minutesQuoted) });
  }
  const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
  return [...byPolicy].sort(([a], [b]) => (a < b ? -1 : 1)).map(([policy, rs]) => {
    const first = Math.min(...rs.map(r => r.utcDay));
    const net = new Map<string, number>();
    const mark = new Map<string, number>();
    // the mark is a level, so a day's share of it is its change: the days then add up to the last one
    for (const r of [...rs].sort((a, b) => a.utcDay - b.utcDay)) {
      net.set(`${r.utcDay}:${r.conditionId}`, r.rewardUsd + r.fillPnlUsd + r.inventoryMarkUsd - (mark.get(r.conditionId) ?? 0));
      mark.set(r.conditionId, r.inventoryMarkUsd);
    }
    const cells: NetRow[] = [...observed]
      .filter(([, o]) => o.utcDay >= first)
      .map(([k, o]) => ({ conditionId: o.conditionId, event: eventOf(o.conditionId) || o.conditionId, utcDay: o.utcDay, net: net.get(k) ?? 0, days: o.minutes / 1440 }));
    const netUsd = sum(cells, c => c.net);
    const marketDays = sum(cells, c => c.days);
    const events = new Set(cells.map(c => c.event)).size;
    const days = new Set(cells.map(c => c.utcDay)).size;
    const enough = marketDays >= SHADOW_RULES.minMarketDays && events >= SHADOW_RULES.minEvents && days >= SHADOW_RULES.minDays;
    const [el, eh] = enough ? rateInterval(cells, c => c.event, resamples, seed) : [NaN, NaN];
    const [dl, dh] = enough ? rateInterval(cells, c => c.utcDay, resamples, seed) : [NaN, NaN];
    const low = Math.min(el, dl);
    const high = Math.max(eh, dh);
    return {
      policy,
      verdict: !enough ? 'insufficient data' : low > 0 ? 'edge' : high < 0 ? 'loses' : 'no edge shown',
      marketDays,
      markets: new Set(cells.map(c => c.conditionId)).size,
      events,
      days,
      rewardUsd: sum(rs, r => r.rewardUsd),
      fillPnlUsd: sum(rs, r => r.fillPnlUsd),
      inventoryMarkUsd: sum([...mark.values()], x => x),
      netUsd,
      ...(enough ? { netPerMarketDay: netUsd / marketDays, low, high } : {}),
    };
  });
}
