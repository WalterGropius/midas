// Manifold Markets (play money). Useful as a live-execution sandbox: the full
// order path runs end to end without real money. Markets are addressed as
// 'manifold:<contractId>'.
//
// Verified against the live API and its published docs on 2026-12-21:
// - Binary markets are `cpmm-1`: pool shares y (YES) and n (NO) with
//   y^p · n^(1−p) constant, probability = p·n / ((1−p)·y + p·n). The "book" is
//   that curve cut into one-cent steps, so paper fills pay the real slippage.
// - `lastBetTime` is the last trade against the pool, not the time of the
//   answer (2026-12-29: 22 h old on a quiet market, seconds on a busy one).
// - Trades carry no fee. API limit: 500 requests a minute per IP.
// - A resolved market reports YES, NO, MKT (pays `resolutionProbability`) or
//   CANCEL (stakes returned: no outcome). `resolutionProbability` is present
//   for all four, so only MKT may use it.
// - A limit order whose rest is unfilled keeps resting unless it expires.
import type { BookLevel } from '@midas/core';
import { config } from '../config';
import { fetchJson } from '../util/async';
import type { Book, OrderAck, Venue, VenueMarket, VenueOrder } from './types';

const PREFIX = 'manifold:';
const LADDER_STEPS = 10;

type Raw = Record<string, any>;

export function fromManifold(m: Raw): VenueMarket | undefined {
  // 'CASH' markets paid real prizes; this adapter is play money only
  if (!m?.id || m.outcomeType !== 'BINARY' || m.token === 'CASH') return undefined;
  const p = Number(m.probability ?? NaN);
  const closed = Boolean(m.isResolved) || (Number(m.closeTime) > 0 && Number(m.closeTime) <= Date.now());
  const mkt = Number(m.resolutionProbability ?? NaN);
  const resolvedYes = !m.isResolved
    ? undefined
    : m.resolution === 'YES'
      ? 1
      : m.resolution === 'NO'
        ? 0
        : m.resolution === 'MKT' && mkt >= 0 && mkt <= 1
          ? mkt
          : undefined;
  return {
    conditionId: `${PREFIX}${m.id}`,
    marketId: String(m.id),
    question: String(m.question ?? ''),
    slug: String(m.slug ?? ''),
    description: typeof m.textDescription === 'string' ? m.textDescription.slice(0, 4000) : '',
    category: (m.groupSlugs?.[0] as string) ?? 'manifold',
    endDate: m.closeTime ? new Date(Number(m.closeTime)).toISOString() : '',
    yesTokenId: String(m.id),
    noTokenId: String(m.id),
    tickSize: 0.01,
    minOrderSize: 1,
    negRisk: false,
    eventId: '',
    negRiskMarketId: '',
    outcomeLabel: '',
    feeRate: 0,
    active: !closed,
    closed,
    bestBid: Math.max(0.01, p - 0.005),
    bestAsk: Math.min(0.99, p + 0.005),
    lastPrice: p,
    volumeDay: Number(m.volume24Hours ?? 0),
    liquidity: Number(m.totalLiquidity ?? 0),
    resolvedYes,
  };
}

/** The pool's price of YES. */
export function cpmmProb(y: number, n: number, p: number): number {
  return (p * n) / ((1 - p) * y + p * n);
}

/** Mana to pay and shares received for buying `outcome` until YES trades at `target`. */
export function cpmmBuyTo(pool: { y: number; n: number; p: number }, outcome: 'YES' | 'NO', target: number): { cost: number; shares: number } {
  // a NO purchase is a YES purchase in the mirrored pool
  const [y, n, p, q] = outcome === 'YES' ? [pool.y, pool.n, pool.p, target] : [pool.n, pool.y, 1 - pool.p, 1 - target];
  const ratio = ((p / (1 - p)) * (1 - q)) / q;
  const n2 = (y ** p * n ** (1 - p)) / ratio ** p;
  const cost = n2 - n;
  return cost > 0 ? { cost, shares: y + cost - n2 * ratio } : { cost: 0, shares: 0 };
}

/** The curve as a ladder: each level is one cent of price movement at its average price. */
export function manifoldBook(m: Raw, outcome: 'YES' | 'NO'): Pick<Book, 'bids' | 'asks'> {
  const pool = { y: Number(m.pool?.YES), n: Number(m.pool?.NO), p: Number(m.p) };
  if (m.mechanism !== 'cpmm-1' || !(pool.y > 0 && pool.n > 0 && pool.p > 0 && pool.p < 1)) throw new Error('manifold: no cpmm-1 pool');
  const start = cpmmProb(pool.y, pool.n, pool.p);
  const buys = (side: 'YES' | 'NO'): BookLevel[] => {
    const out: BookLevel[] = [];
    let prev = { cost: 0, shares: 0 };
    for (let i = 1; i <= LADDER_STEPS; i++) {
      const target = start + (side === 'YES' ? 0.01 : -0.01) * i;
      if (target > 0.99 || target < 0.01) break;
      const cum = cpmmBuyTo(pool, side, target);
      const size = cum.shares - prev.shares;
      if (size > 0) out.push({ price: (cum.cost - prev.cost) / size, size });
      prev = cum;
    }
    return out;
  };
  // selling one side is buying the other: a complete set is always worth 1
  return {
    asks: buys(outcome),
    bids: buys(outcome === 'YES' ? 'NO' : 'YES').map(l => ({ price: 1 - l.price, size: l.size })),
  };
}

export function parseBets(rows: Raw[], fidelityMin = 1): { tMs: number; p: number }[] {
  const step = Math.max(1, fidelityMin) * 60_000;
  const last = new Map<number, { tMs: number; p: number }>();
  for (const b of [...rows].sort((a, c) => Number(a.createdTime) - Number(c.createdTime))) {
    const [tMs, p] = [Number(b.createdTime), Number(b.probAfter)];
    // a resting limit order has amount 0 and moved nothing
    if (tMs > 0 && p > 0 && p < 1 && Number(b.amount) !== 0) last.set(Math.floor(tMs / step), { tMs, p });
  }
  return [...last.values()];
}

function headers(): Record<string, string> {
  return { Authorization: `Key ${config.venues.manifoldApiKey}`, 'Content-Type': 'application/json' };
}

const url = (path: string) => `${config.venues.manifoldUrl}${path}`;

export const manifold: Venue = {
  id: 'manifold',
  canTrade: () => Boolean(config.venues.manifoldApiKey),
  owns: id => id.startsWith(PREFIX),

  async getMarkets(ids) {
    const out: VenueMarket[] = [];
    for (const id of ids) {
      const vm = fromManifold(await fetchJson<Raw>(url(`/market/${id.slice(PREFIX.length)}`)));
      if (vm) out.push(vm);
    }
    return out;
  },

  async search(query, limit = 20) {
    const res = await fetchJson<Raw[]>(url(`/search-markets?term=${encodeURIComponent(query)}&limit=${limit}&filter=open&contractType=BINARY`));
    return res.map(fromManifold).filter((m): m is VenueMarket => Boolean(m));
  },

  async getBook(market, outcome): Promise<Book> {
    // read the pool now: the cached price may be a minute old and orders are sized on this
    const m = await fetchJson<Raw>(url(`/market/${market.marketId}`));
    return { ...manifoldBook(m, outcome), tsMs: Date.now(), venueTsMs: Number(m.lastBetTime) || undefined, tickSize: 0.01, minOrderSize: 1 };
  },

  async priceHistory(market, { minutes, fidelityMin }) {
    const rows = await fetchJson<Raw[]>(url(`/bets?contractId=${market.marketId}&afterTime=${Date.now() - minutes * 60_000}&limit=1000`));
    return parseBets(rows, fidelityMin);
  },

  async placeOrder(o: VenueOrder): Promise<OrderAck> {
    if (!this.canTrade()) return { ok: false, externalId: '', status: 'rejected', filledSize: 0, avgPrice: 0, error: 'MANIFOLD_API_KEY missing' };
    if (o.side === 'SELL') {
      const r = await fetchJson<Raw>(url(`/market/${o.market.marketId}/sell`), {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ outcome: o.outcome, shares: o.size }),
      });
      // a sale comes back as a bet with negative amount and shares: report what it says, not what was asked
      const shares = Math.abs(Number(r.shares ?? o.size));
      const mana = Math.abs(Number(r.amount ?? o.size * o.price));
      return {
        ok: true,
        externalId: String(r.betId ?? r.id ?? ''),
        status: shares >= o.size - 1e-6 ? 'filled' : 'partial',
        filledSize: shares,
        avgPrice: shares > 0 ? mana / shares : 0,
      };
    }
    const outcome = o.outcome;
    const amount = Math.max(1, Math.round(o.size * o.price));
    // limitProb is always expressed as P(YES)
    const limitProb = Math.min(0.99, Math.max(0.01, outcome === 'YES' ? o.price : 1 - o.price));
    const takesOnly = o.orderType === 'FAK' || o.orderType === 'FOK';
    const r = await fetchJson<Raw>(url('/bet'), {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        contractId: o.market.marketId,
        amount,
        outcome,
        limitProb: Number(limitProb.toFixed(2)),
        // an immediate order must not leave its remainder resting
        ...(takesOnly ? { expiresMillisAfter: 1_000 } : {}),
      }),
    });
    const shares = Number(r.shares ?? 0);
    return {
      ok: true,
      externalId: String(r.betId ?? ''),
      status: r.isFilled ? 'filled' : shares > 0 ? 'partial' : takesOnly ? 'cancelled' : 'open',
      filledSize: shares,
      avgPrice: shares > 0 ? Number(r.amount ?? amount) / shares : 0,
    };
  },

  async cancelOrder(externalId) {
    if (!this.canTrade() || !externalId) return;
    await fetchJson(url(`/bet/cancel/${externalId}`), { method: 'POST', headers: headers() });
  },

  async cancelAll() {
    /* Manifold limit orders expire or are cancelled individually */
  },
};
