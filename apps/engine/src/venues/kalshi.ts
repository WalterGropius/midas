// Kalshi (read-only for now). Markets are addressed as 'kalshi:<TICKER>'.
// Trading requires RSA-PSS signed requests and a US account; the order methods
// refuse until that path is implemented and verified.
//
// Verified against the live API and docs.kalshi.com on 2026-12-21:
// - Prices are `*_dollars` strings and quantities `*_fp` strings; the integer
//   cent fields are gone. An empty side quotes 0.0000 / 1.0000 with size 0.
// - The book is `orderbook_fp: { yes_dollars, no_dollars }`: bids only, on both
//   sides, ascending (best LAST). It carries no time of any kind (2026-12-29).
// - `result` appears at `determined` but can still be disputed and amended;
//   only `finalized` is ground truth. A `scalar` result pays
//   `settlement_value_dollars` per YES contract.
// - Taker fee = 0.07 × fee_multiplier × contracts × p × (1 − p). The multiplier
//   and fee type live on the series and an event may override them.
// - `mutually_exclusive` (collateral return MECNET) is the exchange's word that
//   at most one market of the event resolves YES. Nothing says the listed
//   outcomes cover every case, so a group is never exhaustive.
// - Unauthenticated reads answer 429 after a small burst.
import type { BookLevel } from '@midas/core';
import { config } from '../config';
import { logger } from '../log';
import { fetchJson, limiter, retry } from '../util/async';
import type { Book, OrderAck, OutcomeGroup, Venue, VenueMarket } from './types';

const log = logger('kalshi');
const PREFIX = 'kalshi:';
const TAKER_FEE = 0.07;

type Raw = Record<string, any>;

function n(v: unknown): number {
  return v === undefined || v === null || v === '' ? NaN : Number(v);
}

const gate = limiter(2);

function get<T>(path: string): Promise<T> {
  return gate(() => retry(() => fetchJson<T>(`${config.venues.kalshiUrl}${path}`), { label: 'kalshi', attempts: 5, baseMs: 1_000 }));
}

/** A quote nobody stands behind (size 0) is no quote. */
function quote(m: Raw, side: 'yes_bid' | 'yes_ask'): number {
  const p = n(m[`${side}_dollars`]);
  return n(m[`${side}_size_fp`]) > 0 && p > 0 && p < 1 ? p : NaN;
}

/** Tick valid at every price: the finest steps apply only near 0 and 1, so take the coarsest. */
function tick(m: Raw): number {
  const steps = ((m.price_ranges ?? []) as Raw[]).map(r => n(r.step)).filter(s => s > 0);
  return steps.length ? Math.max(...steps) : 0.01;
}

/** Quadratic coefficient for a series (or event override); undefined when the structure is not p(1−p). */
export function kalshiFeeRate(feeType: unknown, multiplier: unknown): number | undefined {
  const mult = n(multiplier);
  return /^quadratic/.test(String(feeType ?? '')) && mult >= 0 ? TAKER_FEE * mult : undefined;
}

export function fromKalshi(m: Raw, extra: { feeRate?: number; category?: string } = {}): VenueMarket | undefined {
  // 'scalar' markets settle anywhere in a range: not a yes/no question
  if (!m?.ticker || (m.market_type && m.market_type !== 'binary')) return undefined;
  const status = String(m.status ?? '');
  const result = String(m.result ?? '');
  const settled = n(m.settlement_value_dollars);
  const resolvedYes =
    status !== 'finalized' ? undefined : result === 'yes' ? 1 : result === 'no' ? 0 : result === 'scalar' && settled >= 0 && settled <= 1 ? settled : undefined;
  const bestBid = quote(m, 'yes_bid');
  const bestAsk = quote(m, 'yes_ask');
  const last = n(m.last_price_dollars);
  return {
    conditionId: `${PREFIX}${m.ticker}`,
    marketId: String(m.ticker),
    question: [...new Set([m.title, m.yes_sub_title].filter(Boolean))].join(' — '),
    slug: String(m.ticker).toLowerCase(),
    description: [m.rules_primary, m.rules_secondary].map(s => String(s ?? '').trim()).filter(Boolean).join('\n\n').slice(0, 4000),
    category: extra.category || 'kalshi',
    endDate: String(m.close_time ?? m.expected_expiration_time ?? ''),
    yesTokenId: String(m.ticker),
    noTokenId: String(m.ticker),
    tickSize: tick(m),
    minOrderSize: 1,
    negRisk: false,
    eventId: String(m.event_ticker ?? ''),
    negRiskMarketId: '',
    outcomeLabel: String(m.yes_sub_title ?? ''),
    feeRate: extra.feeRate ?? TAKER_FEE,
    active: status === 'active',
    closed: ['closed', 'determined', 'disputed', 'amended', 'finalized'].includes(status),
    bestBid,
    bestAsk,
    // 0.0000 means it never traded
    lastPrice: last > 0 ? last : Number.isFinite(bestBid) && Number.isFinite(bestAsk) ? (bestBid + bestAsk) / 2 : NaN,
    volumeDay: n(m.volume_24h_fp) || 0,
    // the API no longer reports resting liquidity; the best quotes are what is known
    liquidity: (n(m.yes_bid_size_fp) || 0) * (bestBid || 0) + (n(m.yes_ask_size_fp) || 0) * (1 - (bestAsk || 1)),
    resolvedYes,
  };
}

type FpBook = { orderbook_fp?: { yes_dollars?: [string, string][] | null; no_dollars?: [string, string][] | null } };

export function parseKalshiBook(r: FpBook, outcome: 'YES' | 'NO'): Pick<Book, 'bids' | 'asks'> {
  // a changed shape must fail loudly: read as "empty" it would look like an illiquid market
  if (!r?.orderbook_fp) throw new Error('kalshi orderbook: orderbook_fp missing');
  const side = (rows: [string, string][] | null | undefined): BookLevel[] =>
    (rows ?? []).map(([p, q]) => ({ price: Number(p), size: Number(q) })).filter(l => l.price > 0 && l.price < 1 && l.size > 0);
  const yes = side(r.orderbook_fp.yes_dollars);
  const no = side(r.orderbook_fp.no_dollars);
  const [own, other] = outcome === 'YES' ? [yes, no] : [no, yes];
  return {
    bids: own.sort((a, b) => b.price - a.price),
    // both sides are bids; a bid of x on the other side is an ask of 1 − x on this one
    asks: other.map(l => ({ price: Number((1 - l.price).toFixed(4)), size: l.size })).sort((a, b) => a.price - b.price),
  };
}

export function parseCandles(rows: Raw[] | undefined): { tMs: number; p: number }[] {
  const out: { tMs: number; p: number }[] = [];
  for (const c of rows ?? []) {
    const bid = n(c.yes_bid?.close_dollars);
    const ask = n(c.yes_ask?.close_dollars);
    // a candle without trades has no close; the quote is the price then, if both sides stand
    const p = n(c.price?.close_dollars) > 0 ? n(c.price.close_dollars) : bid > 0 && ask < 1 ? (bid + ask) / 2 : NaN;
    const tMs = n(c.end_period_ts) * 1000;
    if (tMs > 0 && p > 0 && p < 1) out.push({ tMs, p });
  }
  return out.sort((a, b) => a.tMs - b.tMs);
}

/**
 * An event as an outcome group, or nothing when the exchange does not vouch for
 * a single winner. Never exhaustive: "none of the above" is always possible.
 */
export function groupFromKalshiEvent(ev: Raw, feeRate?: number): OutcomeGroup | undefined {
  if (!ev?.event_ticker || ev.mutually_exclusive !== true || ev.collateral_return_type !== 'MECNET') return undefined;
  const raw = (ev.markets ?? []) as Raw[];
  // An outcome that has won (even provisionally) or paid a fraction decides or breaks the structure.
  if (raw.some(m => ['yes', 'scalar'].includes(String(m.result ?? '')))) return undefined;
  const markets = raw.map(m => fromKalshi(m, { feeRate, category: ev.category })).filter((m): m is VenueMarket => Boolean(m?.active));
  if (markets.length < 2) return undefined;
  const ends = markets.map(m => Date.parse(m.endDate)).filter(Number.isFinite);
  return {
    venue: 'kalshi',
    eventId: String(ev.event_ticker),
    title: String(ev.title ?? ''),
    markets,
    mutuallyExclusive: true,
    exhaustive: false,
    endDate: ends.length ? new Date(Math.max(...ends)).toISOString() : '',
    volumeDay: markets.reduce((s, m) => s + m.volumeDay, 0),
  };
}

// Series, fee and category change rarely; a refresh every minute must not re-read them.
interface EventMeta {
  series: string;
  category: string;
  feeRate: number;
}
const META_TTL_MS = 60 * 60_000;
const metaCache = new Map<string, { at: number; meta: Promise<EventMeta> }>();

async function loadMeta(ev: Raw): Promise<EventMeta> {
  const series = String(ev.series_ticker ?? '');
  const s = (await get<{ series?: Raw }>(`/series/${encodeURIComponent(series)}`)).series ?? {};
  const rate = ev.fee_type_override ? kalshiFeeRate(ev.fee_type_override, ev.fee_multiplier_override ?? 1) : kalshiFeeRate(s.fee_type, s.fee_multiplier);
  if (rate === undefined) log.warn('unknown fee structure; assuming the general schedule', { series, type: ev.fee_type_override ?? s.fee_type });
  return { series, category: String(s.category ?? ev.category ?? ''), feeRate: rate ?? TAKER_FEE };
}

function eventMeta(eventTicker: string, known?: Raw): Promise<EventMeta> {
  const hit = metaCache.get(eventTicker);
  if (hit && Date.now() - hit.at < META_TTL_MS) return hit.meta;
  const meta = (async () => loadMeta(known ?? (await get<{ event?: Raw }>(`/events/${encodeURIComponent(eventTicker)}`)).event ?? {}))();
  metaCache.set(eventTicker, { at: Date.now(), meta });
  meta.catch(() => metaCache.delete(eventTicker));
  return meta;
}

/** Fee and category are worth a request but never the market itself: without them the general fee applies. */
async function metaOrDefault(eventTicker: string): Promise<EventMeta | undefined> {
  try {
    return eventTicker ? await eventMeta(eventTicker) : undefined;
  } catch (err) {
    log.warn('event metadata unavailable; assuming the general fee', { event: eventTicker, err: String(err).slice(0, 160) });
    return undefined;
  }
}

async function enrich(rows: Raw[]): Promise<VenueMarket[]> {
  const out = await Promise.all(rows.map(async m => fromKalshi(m, await metaOrDefault(String(m.event_ticker ?? '')))));
  return out.filter((m): m is VenueMarket => Boolean(m));
}

const notYet = async (): Promise<OrderAck> => ({
  ok: false,
  externalId: '',
  status: 'rejected',
  filledSize: 0,
  avgPrice: 0,
  error: 'Kalshi trading is not implemented yet (read-only adapter)',
});

export const kalshi: Venue = {
  id: 'kalshi',
  canTrade: () => false,
  owns: id => id.startsWith(PREFIX),

  async getMarkets(ids) {
    const tickers = ids.map(id => id.slice(PREFIX.length));
    const rows: Raw[] = [];
    for (let i = 0; i < tickers.length; i += 50) {
      const chunk = tickers.slice(i, i + 50).map(encodeURIComponent).join(',');
      rows.push(...((await get<{ markets?: Raw[] }>(`/markets?limit=1000&tickers=${chunk}`)).markets ?? []));
    }
    return enrich(rows);
  },

  // There is no text search. Titles are matched on the event list, because
  // /markets is dominated by machine-made combination markets.
  async search(query, limit = 20) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const out: VenueMarket[] = [];
    let cursor = '';
    for (let page = 0; page < 10 && out.length < limit; page++) {
      const r = await get<{ events?: Raw[]; cursor?: string }>(`/events?status=open&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      for (const ev of r.events ?? []) {
        const hay = `${ev.title ?? ''} ${ev.sub_title ?? ''} ${ev.event_ticker}`.toLowerCase();
        if (out.length >= limit || !words.every(w => hay.includes(w))) continue;
        const rows = (await get<{ markets?: Raw[] }>(`/markets?status=open&limit=${limit}&event_ticker=${encodeURIComponent(ev.event_ticker)}`)).markets ?? [];
        out.push(...(await enrich(rows)));
      }
      cursor = r.cursor ?? '';
      if (!cursor) break;
    }
    return out.slice(0, limit);
  },

  async getBook(market, outcome): Promise<Book> {
    const r = await get<FpBook>(`/markets/${encodeURIComponent(market.marketId)}/orderbook`);
    return { ...parseKalshiBook(r, outcome), tsMs: Date.now(), tickSize: market.tickSize, minOrderSize: market.minOrderSize };
  },

  async priceHistory(market, { minutes, fidelityMin = 1 }) {
    const { series } = await eventMeta(market.eventId);
    const end = Math.floor(Date.now() / 1000);
    // the exchange serves 1-minute, hourly and daily candles only
    const interval = fidelityMin >= 1440 ? 1440 : fidelityMin >= 60 ? 60 : 1;
    const r = await get<{ candlesticks?: Raw[] }>(
      `/series/${encodeURIComponent(series)}/markets/${encodeURIComponent(market.marketId)}/candlesticks?start_ts=${end - minutes * 60}&end_ts=${end}&period_interval=${interval}`
    );
    const step = Math.max(1, fidelityMin) * 60_000;
    const byBucket = new Map<number, { tMs: number; p: number }>();
    for (const c of parseCandles(r.candlesticks)) byBucket.set(Math.floor(c.tMs / step), c);
    return [...byBucket.values()];
  },

  async outcomeGroup(eventId) {
    const r = await get<{ event?: Raw }>(`/events/${encodeURIComponent(eventId)}?with_nested_markets=true`);
    if (!r.event || !groupFromKalshiEvent(r.event)) return undefined;
    // the fee decides whether a basket pays: without it there is no group
    return groupFromKalshiEvent(r.event, (await eventMeta(eventId, r.event)).feeRate);
  },

  placeOrder: notYet,
  async cancelOrder() {},
  async cancelAll() {},
};
