// Contract tests: each venue's recorded answers (2026-12-21, trimmed) through
// its adapter. `npm run venues:check` asks the live services the same things.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { bookProblems, marketProblems } from '../src/venues/check';
import { fromKalshi, groupFromKalshiEvent, kalshi, kalshiFeeRate, parseCandles, parseKalshiBook } from '../src/venues/kalshi';
import { cpmmBuyTo, cpmmProb, fromManifold, manifold, manifoldBook, parseBets } from '../src/venues/manifold';
import { fromGamma, polymarket } from '../src/venues/polymarket';
import type { VenueOrder } from '../src/venues';

const load = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/venues/${name}.json`, import.meta.url)), 'utf8'));
const K = load('kalshi');
const M = load('manifold');
const P = load('polymarket');

function stubFetch(answer: (url: string) => unknown) {
  const calls: { url: string; body?: any }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(answer(url)));
  });
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

describe('Kalshi contract', () => {
  it('maps a live market from the dollar-string fields', () => {
    const m = fromKalshi(K.active)!;
    expect(m).toMatchObject({ conditionId: `kalshi:${K.active.ticker}`, active: true, closed: false, bestBid: 0.1, bestAsk: 0.12, lastPrice: 0.12, tickSize: 0.01, feeRate: 0.07, resolvedYes: undefined });
    expect(m.volumeDay).toBeCloseTo(0.4);
    expect(marketProblems(m)).toEqual([]);
  });

  it('reads a side nobody quotes as NaN, not as a price of 0 or 1', () => {
    const m = fromKalshi(K.oneSided)!;
    expect(m.bestBid).toBeNaN();
    expect(m.bestAsk).toBeGreaterThan(0);
    expect(fromKalshi({ ...K.active, yes_ask_dollars: '1.0000', yes_ask_size_fp: '0.00' })!.bestAsk).toBeNaN();
  });

  it('counts only a finalized result as ground truth', () => {
    expect(K.determined).toMatchObject({ status: 'determined', result: 'yes' });
    expect(fromKalshi(K.determined)).toMatchObject({ resolvedYes: undefined, closed: true, active: false });
    expect(fromKalshi({ ...K.determined, status: 'disputed' })).toMatchObject({ resolvedYes: undefined, closed: true });
    expect(fromKalshi(K.closed)).toMatchObject({ resolvedYes: undefined, closed: true });
    expect(fromKalshi(K.yes)!.resolvedYes).toBe(1);
    expect(fromKalshi(K.no)!.resolvedYes).toBe(0);
    expect(fromKalshi(K.scalar)!.resolvedYes).toBe(Number(K.scalar.settlement_value_dollars));
    expect(fromKalshi({ ...K.scalar, settlement_value_dollars: undefined })!.resolvedYes).toBeUndefined();
    expect(fromKalshi({ ...K.active, status: 'inactive' })).toMatchObject({ active: false, closed: false });
    expect(fromKalshi({ ...K.active, market_type: 'scalar' })).toBeUndefined();
  });

  it('turns two bid ladders into best-first books that mirror each other', () => {
    const yes = parseKalshiBook(K.book, 'YES');
    const no = parseKalshiBook(K.book, 'NO');
    expect(yes.bids[0]).toEqual({ price: 0.1, size: 760.3 });
    expect(yes.asks[0]).toEqual({ price: 0.12, size: 504.2 });
    expect(no.bids[0].price).toBe(0.88);
    expect(no.asks[0].price).toBe(0.9);
    for (const b of [yes, no]) expect(bookProblems({ ...b, tsMs: 0 })).toEqual([]);
    expect(parseKalshiBook(K.bookOneSided, 'YES')).toMatchObject({ bids: [], asks: [{ price: 0.97 }, { price: 0.98 }, { price: 0.99 }] });
    // the pre-2026 shape must not read as an empty market
    expect(() => parseKalshiBook({ orderbook: { yes: [[10, 5]], no: [] } } as never, 'YES')).toThrow(/orderbook_fp/);
  });

  it('takes the fee from the series and refuses unknown structures', () => {
    expect(kalshiFeeRate(K.series.fee_type, K.series.fee_multiplier)).toBeCloseTo(0.07);
    expect(kalshiFeeRate('quadratic', 0.5)).toBeCloseTo(0.035);
    expect(kalshiFeeRate('quadratic', 0)).toBe(0);
    expect(kalshiFeeRate('flat', 1)).toBeUndefined();
    expect(kalshiFeeRate('quadratic', undefined)).toBeUndefined();
  });

  it('uses the coarsest tick when the grid is finer near 0 and 1', () => {
    const price_ranges = [{ start: '0', end: '0.1', step: '0.0010' }, { start: '0.1', end: '0.9', step: '0.0100' }, { start: '0.9', end: '1', step: '0.0010' }];
    expect(fromKalshi({ ...K.active, price_ranges })!.tickSize).toBe(0.01);
  });

  it('groups only events the exchange calls mutually exclusive, and never as exhaustive', () => {
    const g = groupFromKalshiEvent(K.event, 0.07)!;
    expect(g).toMatchObject({ venue: 'kalshi', mutuallyExclusive: true, exhaustive: false });
    expect(g.markets).toHaveLength(K.event.markets.length);
    expect(groupFromKalshiEvent({ ...K.event, mutually_exclusive: false })).toBeUndefined();
    expect(groupFromKalshiEvent({ ...K.event, collateral_return_type: 'DIRECNET' })).toBeUndefined();
    const won = K.event.markets.map((m: object, i: number) => (i === 0 ? { ...m, status: 'determined', result: 'yes' } : m));
    expect(groupFromKalshiEvent({ ...K.event, markets: won })).toBeUndefined();
  });

  it('prices a candle without trades from its quotes', () => {
    expect(parseCandles(K.candles.candlesticks).map(c => c.p)).toEqual([0.1, expect.closeTo(0.11)]);
    expect(parseCandles([{ end_period_ts: 1, price: {}, yes_bid: { close_dollars: '0.0000' }, yes_ask: { close_dollars: '0.5000' } }])).toEqual([]);
  });

  it('batches tickers, looks fees up once per event, and cannot trade', async () => {
    const calls = stubFetch(url => (url.includes('/series/') ? { series: { ...K.series, fee_multiplier: 0.5 } } : url.includes('/events/') ? { event: { ...K.event, event_ticker: 'EV1' } } : { markets: [{ ...K.active, event_ticker: 'EV1' }, { ...K.no, event_ticker: 'EV1' }] }));
    const ms = await kalshi.getMarkets(['kalshi:A', 'kalshi:B']);
    expect(ms.map(m => m.feeRate)).toEqual([0.035, 0.035]);
    expect(calls.map(c => new URL(c.url).pathname.split('/').at(-2) + '/' + new URL(c.url).pathname.split('/').at(-1))).toEqual(['v2/markets', 'events/EV1', `series/${K.event.series_ticker}`]);
    expect(kalshi.canTrade()).toBe(false);
    expect((await kalshi.placeOrder({} as VenueOrder)).ok).toBe(false);
  });
});

describe('Manifold contract', () => {
  it('maps resolution states; a cancelled market has no outcome', () => {
    expect(fromManifold(M.open)).toMatchObject({ active: true, closed: false, resolvedYes: undefined, feeRate: 0 });
    expect(fromManifold(M.yes)!.resolvedYes).toBe(1);
    expect(fromManifold(M.no)!.resolvedYes).toBe(0);
    expect(fromManifold(M.mkt)!.resolvedYes).toBe(M.mkt.resolutionProbability);
    expect(M.cancel.resolutionProbability).toBeDefined();
    expect(fromManifold(M.cancel)).toMatchObject({ resolvedYes: undefined, closed: true });
    expect(fromManifold({ ...M.open, closeTime: 1 })).toMatchObject({ active: false, closed: true });
    expect(fromManifold({ ...M.open, token: 'CASH' })).toBeUndefined();
  });

  it('reproduces the quoted probability and the shares real trades received', () => {
    expect(cpmmProb(M.open.pool.YES, M.open.pool.NO, M.open.p)).toBeCloseTo(M.open.probability, 9);
    expect(M.trades.length).toBeGreaterThan(0);
    for (const { bet, after } of M.trades) {
      // undo the trade to get the pool it met: the buyer's mana went to both sides, the shares came from one
      const y = after.pool.YES - bet.amount + (bet.outcome === 'YES' ? bet.shares : 0);
      const n = after.pool.NO - bet.amount + (bet.outcome === 'NO' ? bet.shares : 0);
      expect(cpmmProb(y, n, after.p)).toBeCloseTo(bet.probBefore, 6);
      const r = cpmmBuyTo({ y, n, p: after.p }, bet.outcome, bet.probAfter);
      expect(r.cost / bet.amount).toBeCloseTo(1, 4);
      expect(r.shares / bet.shares).toBeCloseTo(1, 4);
    }
  });

  it('builds sound, complementary books from the pool', () => {
    const yes = manifoldBook(M.open, 'YES');
    const no = manifoldBook(M.open, 'NO');
    for (const b of [yes, no]) expect(bookProblems({ ...b, tsMs: 0 })).toEqual([]);
    expect(yes.asks[0].price).toBeGreaterThan(M.open.probability);
    expect(yes.bids[0].price).toBeLessThan(M.open.probability);
    expect(no.asks[0].price).toBeCloseTo(1 - yes.bids[0].price, 9);
    expect(() => manifoldBook({ ...M.open, pool: undefined }, 'YES')).toThrow(/pool/);
  });

  it('takes history from trades only', () => {
    const rows = [
      { createdTime: 120_000, probAfter: 0.6, amount: 5 },
      { createdTime: 61_000, probAfter: 0.5, amount: 5 },
      { createdTime: 130_000, probAfter: 0.9, amount: 0 },
    ];
    expect(parseBets(rows, 1)).toEqual([{ tMs: 61_000, p: 0.5 }, { tMs: 120_000, p: 0.6 }]);
  });

  it('never leaves the rest of an immediate order on the book, and reports sales as executed', async () => {
    const key = config.venues.manifoldApiKey;
    config.venues.manifoldApiKey = 'test';
    try {
      const calls = stubFetch(url => (url.endsWith('/sell') ? { betId: 's', amount: -4, shares: -10 } : { betId: 'b', amount: 0, shares: 0, isFilled: false }));
      const base = { market: fromManifold(M.open)!, outcome: 'YES', tokenId: '', price: 0.5, size: 10 } as const;
      expect(await manifold.placeOrder({ ...base, side: 'BUY', orderType: 'FAK' })).toMatchObject({ status: 'cancelled', filledSize: 0 });
      expect(calls[0].body).toMatchObject({ expiresMillisAfter: 1000, limitProb: 0.5 });
      expect(await manifold.placeOrder({ ...base, side: 'BUY', orderType: 'GTC' })).toMatchObject({ status: 'open' });
      expect(calls[1].body.expiresMillisAfter).toBeUndefined();
      expect(await manifold.placeOrder({ ...base, side: 'SELL', orderType: 'FAK' })).toMatchObject({ status: 'filled', filledSize: 10, avgPrice: 0.4 });
    } finally {
      config.venues.manifoldApiKey = key;
    }
  });
});

describe('Polymarket contract', () => {
  it('maps recorded markets, fee and resolutions', () => {
    const m = fromGamma(P.open)!;
    expect(marketProblems(m)).toEqual([]);
    expect(m.feeRate).toBe(P.open.feeSchedule.rate);
    expect(fromGamma(P.yes)!.resolvedYes).toBe(1);
    expect(fromGamma(P.no)!.resolvedYes).toBe(0);
    expect(fromGamma({ ...P.yes, outcomePrices: '["0.5","0.5"]', umaResolutionStatus: undefined })!.resolvedYes).toBeUndefined();
    expect(fromGamma({ ...P.yes, outcomePrices: '["0.5","0.5"]', umaResolutionStatus: 'resolved' })!.resolvedYes).toBe(0.5);
    expect(fromGamma({ ...P.open, bestBid: undefined })!.bestBid).toBeNaN();
  });

  it('puts the best level first although the venue sends it last', async () => {
    stubFetch(() => P.book);
    const b = await polymarket.getBook(fromGamma(P.open)!, 'YES');
    expect(b.bids[0].price).toBe(Number(P.book.bids.at(-1).price));
    expect(b.asks[0].price).toBe(Number(P.book.asks.at(-1).price));
    expect(bookProblems(b)).toEqual([]);
    stubFetch(() => ({ ...P.book, bids: [] }));
    expect((await polymarket.getBook(fromGamma(P.open)!, 'YES')).bids).toEqual([]);
  });
});
