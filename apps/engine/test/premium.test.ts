// The forward premium record against a scripted venue: what is written down
// when a market is found, and what the tape does to the bid that rests there.
// Any reducer but the shadow ones, an order above all, fails the test.
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineCtx } from '../src/ctx';
import { heldBidOver, premiumScan, tendHeldBids } from '../src/intel/premium';
import { buildReportData, renderReport } from '../src/report';
import type { Conn } from '../src/stdb';
import { tsFromMs, msFromTs } from '../src/util/time';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 10, 12);
const ID = `0x${'a'.repeat(64)}`;
const iso = (ms: number) => new Date(ms).toISOString();

const gamma = (o: Record<string, unknown> = {}) => ({
  conditionId: ID, id: '1', question: 'Will it happen by June?', clobTokenIds: '["yes","no"]', outcomes: '["Yes","No"]', outcomePrices: '["0.4","0.6"]',
  active: true, closed: false, acceptingOrders: true, startDate: iso(T0 - 3 * DAY), endDate: iso(T0 + 90 * DAY), bestBid: 0.39, bestAsk: 0.41,
  feesEnabled: true, feeSchedule: { rate: 0.05 }, volumeNum: 2_000, events: [{ id: '77' }], tags: [{ label: 'Politics' }], ...o,
});

class World {
  now = T0;
  markets: Record<string, unknown>[] = [gamma()];
  noBook = { bids: [{ price: '0.58', size: '10' }, { price: '0.59', size: '30' }], asks: [{ price: '0.65', size: '100' }, { price: '0.62', size: '50' }, { price: '0.61', size: '20' }] };
  life = [0.45, 0.42, 0.4];
  /** taker trades: [minutes after T0, token, side, price, size] */
  trades: [number, 'yes' | 'no', 'BUY' | 'SELL', number, number][] = [];
  /** YES midpoint by minute after T0 */
  mid = (_min: number) => 0.4;
  asked: string[] = [];
  candidates = new Map<string, any>();
  quotes = new Map<string, any>();
  days: any[] = [];

  conn = {
    db: new Proxy({} as Record<string, unknown>, {
      get: (_t, name: string) =>
        name === 'shadowCandidate'
          ? { iter: () => this.candidates.values(), key: { find: (k: string) => this.candidates.get(k) }, kind: { filter: (k: string) => [...this.candidates.values()].filter(c => c.kind === k) } }
          : name === 'shadowQuote'
            ? { iter: () => this.quotes.values() }
            : { iter: () => [].values(), key: { find: () => undefined } },
    }),
    reducers: new Proxy(
      {
        insertShadowCandidates: async ({ rows }: any) => {
          for (const r of rows) if (!this.candidates.has(r.key)) this.candidates.set(r.key, { ...r, status: 'open', foundAt: tsFromMs(this.now) });
        },
        insertShadowQuotes: async ({ quotes }: any) => {
          for (const q of quotes) if (!this.quotes.has(q.ref)) this.quotes.set(q.ref, { ...q, status: 'open', filledShares: 0, placedAt: tsFromMs(this.now), updatedAt: tsFromMs(this.now) });
        },
        // the reducer's rules: fills only grow, the queue only shrinks
        updateShadowQuotes: async ({ updates }: any) => {
          for (const u of updates) {
            const q = this.quotes.get(u.ref);
            if (q.status !== 'open') continue;
            const filledShares = Math.max(q.filledShares, u.filledShares);
            Object.assign(q, { filledShares, queueAhead: Math.min(q.queueAhead, u.queueAhead), filledAt: q.filledAt ?? (filledShares > 0 ? tsFromMs(this.now) : undefined), status: filledShares >= q.size - 1e-6 ? 'filled' : u.cancel ? 'cancelled' : 'open', updatedAt: tsFromMs(this.now) });
          }
        },
        scoreShadowQuotes: async ({ scores }: any) => {
          for (const { ref, ...s } of scores) Object.assign(this.quotes.get(ref), s, { updatedAt: tsFromMs(this.now) });
        },
        settleShadowQuotes: async ({ settlements }: any) => {
          for (const s of settlements) {
            const q = this.quotes.get(s.ref);
            q.settledPnlUsd = q.filledShares * (s.payout - q.price);
          }
        },
      } as Record<string, unknown>,
      {
        get: (t, name: string) => {
          if (!(name in t)) throw new Error(`the premium record called ${name}`);
          return t[name];
        },
      }
    ),
  } as unknown as Conn;

  fetch = async (url: string) => {
    this.asked.push(url);
    const u = new URL(url);
    const answer = (x: unknown) => new Response(JSON.stringify(x));
    if (u.pathname === '/markets/keyset') return answer({ markets: this.markets });
    if (u.pathname === '/markets') return answer(this.markets.filter(m => String(m.closed) === u.searchParams.get('closed')));
    if (u.pathname === '/book') return answer(u.searchParams.get('token_id') === 'no' ? this.noBook : { bids: [], asks: [] });
    if (u.pathname === '/v2/trades') {
      const rows = this.trades.filter(t => T0 + t[0] * MIN <= this.now).map(([min, token_id, side, price, size]) => ({ timestamp: (T0 + min * MIN) / 1000, token_id, side, price, size }));
      return answer({ data: rows.reverse(), pagination: { has_more: false } });
    }
    if (u.pathname === '/v2/prices-history') {
      if (u.searchParams.get('interval') === 'max') return answer({ data: this.life.map((price, i) => ({ timestamp: T0 / 1000 - 86_400 + i * 43_200, price })) });
      const from = Number(u.searchParams.get('start')) * 1000;
      const to = Number(u.searchParams.get('end')) * 1000;
      const data = [];
      for (let t = Math.ceil(from / MIN) * MIN; t <= Math.min(to, this.now); t += MIN) data.push({ timestamp: t / 1000, price: this.mid((t - T0) / MIN) });
      return answer({ data });
    }
    throw new Error(`unexpected request ${url}`);
  };
  ctx = { conn: this.conn } as unknown as EngineCtx;
  at(min: number) {
    this.now = T0 + min * MIN;
    vi.setSystemTime(this.now);
  }
  scan = async () => (await premiumScan(this.ctx, {} as never, {})).result as Record<string, number>;
  bids = () => tendHeldBids(this.ctx, this.now);
  bid = () => this.quotes.get(`premium-no:${ID}`);
}

let w: World;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  w = new World();
  vi.stubGlobal('fetch', w.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('finding a market', () => {
  it('writes down what NO really cost, once', async () => {
    expect(await w.scan()).toMatchObject({ recorded: 1 });
    const c = w.candidates.get(`premium:${ID}`);
    expect(c).toMatchObject({ kind: 'premium', outcome: 'NO', eventId: '77', grp: 'new', entryPrice: 0.61, edgeUsd: 0 });
    expect(c.midPrice).toBeCloseTo(0.6, 12);
    expect(c.feePerShare).toBeCloseTo(0.05 * 0.61 * 0.39, 12);
    const d = JSON.parse(c.detail);
    expect(d.depthOneCentUsd).toBeCloseTo(20 * 0.61 + 50 * 0.62, 9);
    expect(d).toMatchObject({ category: 'politics', endMs: T0 + 90 * DAY, volumeUsd: 2_000 });
    // one NO bid at the best bid, behind the 30 shares already there
    expect(w.bid()).toMatchObject({ outcome: 'NO', side: 'BUY', price: 0.59, queueAhead: 30 });
    expect(w.bid().price * w.bid().size).toBeCloseTo(25, 9);

    w.noBook.asks = [{ price: '0.70', size: '5' }];
    w.at(30);
    expect(await w.scan()).toMatchObject({ new: 0, recorded: 0 });
    expect(w.candidates.get(`premium:${ID}`).entryPrice).toBe(0.61);
  });

  it('leaves out what the rule leaves out, judged on the fresh book and not the listing', async () => {
    w.markets = [gamma({ negRisk: true }), gamma({ sportsMarketType: 'moneyline' }), gamma({ outcomes: '["Up","Down"]' }), gamma({ endDate: iso(T0 + 40 * DAY) }), gamma({ volumeNum: 900 }), gamma({ bestBid: 0.93, bestAsk: 0.95 })];
    expect(await w.scan()).toMatchObject({ listed: 0, recorded: 0 });
    w.markets = [gamma()];
    w.life = [0.4, 0.4, 0.4];
    expect(await w.scan()).toMatchObject({ listed: 1, recorded: 0 });
    w.life = [0.45, 0.42, 0.4];
    w.noBook = { bids: [{ price: '0.04', size: '10' }], asks: [{ price: '0.08', size: '10' }] }; // YES at 94¢
    expect(await w.scan()).toMatchObject({ recorded: 0, unpriced: 1 });
    w.noBook = { bids: [], asks: [{ price: '0.61', size: '10' }] };
    expect(await w.scan()).toMatchObject({ recorded: 0, unpriced: 1 });
    expect(w.quotes.size).toBe(0);
  });
});

describe('the bid that rests', () => {
  it('fills behind its queue from both tokens, and reads the same after a restart', async () => {
    await w.scan();
    w.trades = [
      [-5, 'no', 'SELL', 0.59, 500], // before it was placed
      [10, 'no', 'SELL', 0.59, 20], // eats the queue
      [20, 'no', 'BUY', 0.61, 500], // a taker buying NO never reaches a NO bid
      [30, 'yes', 'BUY', 0.41, 25], // buying YES at 41¢ sells NO at 59¢: 10 left in the queue, 15 for us
    ];
    w.at(60);
    await w.bids();
    expect(w.bid()).toMatchObject({ status: 'open' });
    expect(w.bid().filledShares).toBeCloseTo(15, 9);
    // replaying the same life again must not count the same trades twice
    w.at(120);
    await w.bids();
    expect(w.bid().filledShares).toBeCloseTo(15, 9);
    w.trades.push([150, 'no', 'SELL', 0.58, 500]);
    w.at(180);
    await w.bids();
    expect(w.bid().status).toBe('filled');
    expect(w.bid().filledShares).toBeCloseTo(25 / 0.59, 9);
  });

  it('marks the fill at the midpoint 1, 5 and 30 minutes later', async () => {
    await w.scan();
    w.trades = [[30, 'no', 'SELL', 0.5, 500]];
    w.mid = min => (min <= 31 ? 0.42 : min <= 35 ? 0.43 : 0.45);
    w.at(60);
    await w.bids();
    expect(w.bid()).toMatchObject({ status: 'filled' });
    expect(w.bid().markoutOneMin).toBeUndefined(); // the last horizon is not written yet
    w.at(120);
    await w.bids();
    expect(w.bid().markoutOneMin).toBeCloseTo(0.58 - 0.59, 9);
    expect(w.bid().markoutFiveMin).toBeCloseTo(0.57 - 0.59, 9);
    expect(w.bid().markoutThirtyMin).toBeCloseTo(0.55 - 0.59, 9);
  });

  it('is taken down when the market leaves the rule, and sees no trade after that', async () => {
    await w.scan();
    w.markets = [gamma({ bestBid: 0.92, bestAsk: 0.94 })];
    w.at(60);
    await w.bids();
    expect(w.bid()).toMatchObject({ status: 'cancelled', filledShares: 0 });
    w.trades = [[90, 'no', 'SELL', 0.05, 500]];
    w.at(120);
    await w.bids();
    expect(w.bid().filledShares).toBe(0);

    const m = { active: true, endDate: iso(T0 + 90 * DAY), bestBid: 0.39, bestAsk: 0.41 };
    expect(heldBidOver(m, T0, T0 + 29 * DAY)).toBe('');
    expect(heldBidOver(m, T0, T0 + 30 * DAY)).toBe('30 days');
    expect(heldBidOver({ ...m, endDate: iso(T0 + 50 * DAY) }, T0, T0 + 6 * DAY)).toBe('horizon');
    expect(heldBidOver({ ...m, active: false }, T0, T0)).toBe('market closed');
  });

  it('settles at the payout the resolver wrote, and the report keeps the two records apart', async () => {
    await w.scan();
    w.trades = [[30, 'no', 'SELL', 0.5, 500]];
    w.at(60);
    await w.bids();
    expect(w.bid().settledPnlUsd).toBeUndefined();
    const c = w.candidates.get(`premium:${ID}`);
    Object.assign(c, { status: 'scored', payout: 1, netPerShare: 1 - c.entryPrice - c.feePerShare, scoredAt: tsFromMs(w.now) });
    w.at(120);
    expect(await w.bids()).toMatchObject({ settled: 1 });
    expect(w.bid().settledPnlUsd).toBeCloseTo((25 / 0.59) * 0.41, 9);
    expect(msFromTs(w.bid().placedAt)).toBe(T0);

    const d = buildReportData(w.conn, w.now);
    expect(d.extra.premium).toMatchObject({ kind: 'estimate' });
    expect(d.extra['held-bid']).toMatchObject({ kind: 'estimate' });
    const text = renderReport(d);
    expect(text).toContain('collecting: day 0 of 60');
    expect(text).toContain('premium-no');
  });
});
