// The shadow book on a scripted tape: fills, markouts, the daily roll-up, a
// restart, and proof that the only reducers it can reach are the shadow ones.
import { QUOTE_POLICIES, type BookMoment, type PricePoint, type YesPrint } from '@midas/core';
import { describe, expect, it } from 'vitest';
import type { EngineCtx } from '../src/ctx';
import { chooseMarkets, ShadowBook, shadowReport, type ShadowFeed, type YesBook } from '../src/intel/shadowbook';
import { msFromTs, tsFromMs } from '../src/util/time';
import type { VenueMarket } from '../src/venues';

const MIN = 60_000;
const ID = '0xabc';
const NOON = Date.UTC(2026, 11, 21, 12, 0, 5);

const market = (o: Partial<VenueMarket> = {}): VenueMarket => ({
  conditionId: ID,
  marketId: '1',
  question: 'q',
  slug: 'q',
  description: '',
  category: 'politics',
  endDate: '',
  yesTokenId: 'y',
  noTokenId: 'n',
  tickSize: 0.01,
  minOrderSize: 5,
  negRisk: false,
  eventId: 'e',
  negRiskMarketId: '',
  outcomeLabel: '',
  feeRate: 0,
  active: true,
  closed: false,
  bestBid: 0.49,
  bestAsk: 0.51,
  lastPrice: 0.5,
  volumeDay: 1,
  liquidity: 1,
  rewardsMinSize: 100,
  rewardsMaxSpread: 0.04,
  rewardsDailyRate: 144,
  ...o,
});

/** The tables and reducers F1 defines, in memory, with the same write-once and grow-only rules. */
class FakeDb {
  now = NOON;
  calls: string[] = [];
  quotes = new Map<string, any>();
  days = new Map<string, any>();
  news: any[] = [];
  conn = {
    db: {
      shadowQuote: { iter: () => this.quotes.values() },
      shadowQuoteDay: { iter: () => this.days.values() },
      opportunity: { iter: () => [{ kind: 'reward', conditionId: ID, ok: true, score: 1 }].values() },
      newsItem: { iter: () => this.news.values() },
      market: { conditionId: { find: () => undefined } },
    },
    // any reducer but these four, an order above all, fails the test
    reducers: new Proxy({} as Record<string, unknown>, {
      get: (_, name: string) => async (args: any) => {
        this.calls.push(name);
        const ts = tsFromMs(this.now);
        if (name === 'insertShadowQuotes') {
          for (const q of args.quotes) if (!this.quotes.has(q.ref)) this.quotes.set(q.ref, { ...q, placedAt: ts, status: 'open', filledShares: 0, updatedAt: ts });
        } else if (name === 'updateShadowQuotes') {
          for (const u of args.updates) {
            const q = this.quotes.get(u.ref);
            if (!q || q.status !== 'open') continue;
            const filledShares = Math.max(q.filledShares, Math.min(q.size, u.filledShares));
            this.quotes.set(u.ref, {
              ...q,
              filledShares,
              queueAhead: Math.min(q.queueAhead, u.queueAhead),
              filledAt: q.filledAt ?? (filledShares > 0 ? ts : undefined),
              status: filledShares >= q.size - 1e-6 ? 'filled' : u.cancel ? 'cancelled' : 'open',
            });
          }
        } else if (name === 'scoreShadowQuotes') {
          for (const s of args.scores) {
            const q = this.quotes.get(s.ref);
            if (!q || !(q.filledShares > 0)) continue;
            this.quotes.set(s.ref, {
              ...q,
              markoutOneMin: q.markoutOneMin ?? s.markoutOneMin,
              markoutFiveMin: q.markoutFiveMin ?? s.markoutFiveMin,
              markoutThirtyMin: q.markoutThirtyMin ?? s.markoutThirtyMin,
            });
          }
        } else if (name === 'accrueShadowDays') {
          for (const a of args.items) {
            const utcDay = Math.floor(a.sampleMin / 1440);
            const key = `${utcDay}:${a.policy}:${a.conditionId}`;
            const old = this.days.get(key);
            if (old && a.sampleMin <= old.lastSampleMin) continue;
            this.days.set(key, {
              key,
              utcDay,
              policy: a.policy,
              conditionId: a.conditionId,
              rewardUsd: (old?.rewardUsd ?? 0) + a.rewardUsd,
              fillPnlUsd: (old?.fillPnlUsd ?? 0) + a.fillPnlUsd,
              markoutUsd: (old?.markoutUsd ?? 0) + a.markoutUsd,
              inventoryShares: a.inventoryShares,
              inventoryMarkUsd: a.inventoryMarkUsd,
              minutesQuoted: (old?.minutesQuoted ?? 0) + a.minutes,
              lastSampleMin: a.sampleMin,
            });
          }
        } else throw new Error(`the shadow book must not call ${name}`);
      },
    }),
  };
  list = (policy: string) => [...this.quotes.values()].filter(q => q.policy === policy);
  day = (policy: string) => [...this.days.values()].filter(d => d.policy === policy);
}

class FakeFeed implements ShadowFeed {
  tape: YesPrint[] = [];
  moments: BookMoment[] = [];
  points: PricePoint[] = [];
  yesBook: YesBook | undefined = { bids: [{ price: 0.49, size: 1000 }, { price: 0.48, size: 50 }], asks: [{ price: 0.51, size: 1000 }, { price: 0.52, size: 50 }] };
  constructor(public since: number | undefined) {}
  follow() {}
  drain() {
    return { prints: this.tape.splice(0), books: this.moments.splice(0) };
  }
  mids() {
    return this.points;
  }
  book() {
    return this.yesBook;
  }
  coveredSince() {
    return this.since;
  }
  close() {}
  setMid(tMs: number, p: number, half = 0.01) {
    this.points.push({ tMs, p });
    this.yesBook = { bids: [{ price: p - half, size: 1000 }, { price: p - half - 0.01, size: 50 }], asks: [{ price: p + half, size: 1000 }, { price: p + half + 0.01, size: 50 }] };
    this.moments.push({ tMs, ...this.yesBook });
  }
}

function setup(m: { current: VenueMarket } = { current: market() }) {
  const db = new FakeDb();
  const feed = new FakeFeed(NOON - MIN);
  feed.setMid(NOON - MIN, 0.5);
  const open = () => new ShadowBook({ conn: db.conn } as unknown as Pick<EngineCtx, 'conn'>, feed, async () => [m.current], () => db.now);
  const state = { db, feed, m, book: open(), open };
  const minute = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      db.now += MIN;
      await state.book.tick();
    }
  };
  return { ...state, state, minute };
}

describe('ShadowBook', () => {
  it('quotes both sides under every policy and earns rewards only for quotes that rested', async () => {
    const { db, book, minute } = setup();
    await book.tick();
    for (const p of QUOTE_POLICIES) {
      expect(db.list(p.id).map(q => q.outcome).sort()).toEqual(['NO', 'YES']);
      expect(db.day(p.id)).toEqual([]);
    }
    // half the band out from 0.50 is 0.48, where 50 shares were already waiting
    expect(db.list('half-a').find(q => q.outcome === 'YES')).toMatchObject({ price: 0.48, queueAhead: 50, side: 'BUY' });
    await minute();
    const [d] = db.day('half-a');
    expect(d.minutesQuoted).toBe(1);
    expect(d.rewardUsd).toBeGreaterThan(0);
    // a tenth of a dollar a minute is the whole pool
    expect(d.rewardUsd).toBeLessThan(0.1);
    expect(d).toMatchObject({ fillPnlUsd: 0, inventoryShares: 0, inventoryMarkUsd: 0 });
    // quotes that are where they should be stay, and keep their place in the queue
    expect(db.list('half-a')).toHaveLength(2);
  });

  it('fills from prints behind the queue, never from the quote being touched', async () => {
    const { db, feed, book, minute } = setup();
    await book.tick();
    // the bid falls onto our price without a trade
    feed.setMid(db.now + 1000, 0.49);
    await minute();
    expect([...db.quotes.values()].every(q => q.filledShares === 0)).toBe(true);
    const s = setup();
    await s.book.tick();
    s.feed.tape.push({ tMs: s.db.now + 1000, price: 0.48, size: 80, takerSide: 'SELL' });
    await s.minute();
    const q = s.db.list('half-a').find(x => x.outcome === 'YES')!;
    expect(q.filledShares).toBeCloseTo(30, 9);
    // the naive policy sits further out, at 0.47, and saw nothing
    expect(s.db.list('edge-a').every(x => x.filledShares === 0)).toBe(true);
    const [d] = s.db.day('half-a');
    expect(d.inventoryShares).toBeCloseTo(30, 9);
    // bought at 0.48, could be sold at 0.49
    expect(d.inventoryMarkUsd).toBeCloseTo(0.3, 9);
  });

  it('scores each fill once at 1, 5 and 30 minutes and books the day', async () => {
    const { db, feed, book, minute } = setup();
    await book.tick();
    const t = db.now + 1000;
    feed.tape.push({ tMs: t, price: 0.48, size: 150, takerSide: 'SELL' });
    await minute();
    feed.setMid(t + 30_000, 0.47, 0.02); // after 1 minute: −0.01
    await minute();
    feed.setMid(t + 4 * MIN, 0.45, 0.02); // after 5: −0.03
    await minute(4);
    feed.setMid(t + 20 * MIN, 0.52, 0.06); // after 30: +0.04
    await minute(26);
    const q = db.list('half-a').find(x => x.outcome === 'YES' && x.price === 0.48 && x.filledShares > 0)!;
    expect(q.filledShares).toBeCloseTo(100, 9);
    expect(q.markoutOneMin).toBeCloseTo(-0.01, 9);
    expect(q.markoutFiveMin).toBeCloseTo(-0.03, 9);
    expect(q.markoutThirtyMin).toBeCloseTo(0.04, 9);
    const [d] = db.day('half-a');
    expect(d.markoutUsd).toBeCloseTo(-3, 9);
    // held 100 at 0.48: the midpoint is up, but the bid is 0.46
    expect(d.inventoryMarkUsd).toBeCloseTo(-2, 9);
    const r = shadowReport(db.conn as any).find(x => x.policy === 'half-a')!;
    expect(r.netUsd).toBeCloseTo(d.rewardUsd + d.fillPnlUsd + d.inventoryMarkUsd, 9);
    expect(r).toMatchObject({ verdict: 'insufficient data', markets: 1, events: 1 });
    expect(r.marketDays).toBeCloseTo(32 / 1440, 9);
    expect(r.netPerMarketDay).toBeUndefined();
  });

  it('locks in a pair when both sides fill', async () => {
    const { db, feed, book, minute } = setup();
    await book.tick();
    feed.tape.push({ tMs: db.now + 1000, price: 0.48, size: 150, takerSide: 'SELL' }, { tMs: db.now + 2000, price: 0.52, size: 150, takerSide: 'BUY' });
    await minute();
    const [d] = db.day('half-a');
    expect(d.inventoryShares).toBe(0);
    expect(d.fillPnlUsd).toBeCloseTo(100 * (1 - 0.48 - 0.48), 9);
    await minute(3);
    expect(db.day('half-a')[0].fillPnlUsd).toBeCloseTo(4, 9);
  });

  it('pulls on a fast tape and on news, but only under the policy that says so', async () => {
    const { db, feed, book, minute } = setup();
    await book.tick();
    const t = db.now + 5000;
    feed.setMid(t, 0.475); // a fast move that stops short of the bids at 0.48
    // lands ten seconds after the move: too late for the quotes that were taken down
    feed.tape.push({ tMs: t + 10_000, price: 0.44, size: 500, takerSide: 'SELL' });
    await minute();
    expect(db.list('skew-a').some(q => q.filledShares > 0)).toBe(true);
    expect(db.list('pull-a').every(q => q.filledShares === 0 && q.status === 'cancelled')).toBe(true);
    await minute(12);
    expect(db.list('pull-a').filter(q => q.status === 'open')).toHaveLength(2);
    db.news.push({ marketIds: [ID], ingestedAt: tsFromMs(db.now) });
    await minute();
    expect(db.list('pull-a').some(q => q.status === 'open')).toBe(false);
    expect(db.list('half-a').some(q => q.status === 'open')).toBe(true);
  });

  it('fills quotes the book moved through, print or no print, before any policy could react', async () => {
    const m = { current: market({ feeRate: 0.05 }) };
    const { db, feed, book, minute } = setup(m);
    await book.tick();
    feed.setMid(db.now + 5000, 0.45); // offers at 0.46, bids of ours at 0.48
    await minute();
    for (const p of ['half-a', 'skew-a', 'pull-a']) {
      const q = db.list(p).find(x => x.outcome === 'YES' && x.filledShares > 0)!;
      expect(q).toMatchObject({ price: 0.48, filledShares: q.size, queueAhead: 0 });
      // bought at 0.48, sold at 0.44 by paying the taker fee
      expect(db.day(p)[0].inventoryMarkUsd).toBeCloseTo(q.size * (0.44 - 0.48 - 0.05 * 0.44 * 0.56), 9);
    }
  });

  it('resumes from the tables after a restart: same position, no reward or fills for the gap', async () => {
    const s = setup();
    await s.book.tick();
    s.feed.tape.push({ tMs: s.db.now + 1000, price: 0.48, size: 80, takerSide: 'SELL' });
    await s.minute(3);
    const before = { ...s.db.day('half-a')[0] };
    const openBefore = s.db.list('half-a').filter(q => q.status === 'open').map(q => q.ref);

    // ten minutes later a new process starts; the tape in between is gone
    s.db.now += 10 * MIN;
    s.state.book = s.open();
    s.feed.since = s.db.now - 1000;
    s.feed.tape.push({ tMs: s.db.now - 5 * MIN, price: 0.4, size: 5000, takerSide: 'SELL' });
    await s.state.book.tick();
    for (const ref of openBefore) expect(s.db.quotes.get(ref).status).toBe('cancelled');
    const after = s.db.day('half-a')[0];
    expect(after.inventoryShares).toBeCloseTo(30, 9);
    expect(after.rewardUsd).toBe(before.rewardUsd);
    expect(after.minutesQuoted).toBe(before.minutesQuoted);
    expect(after.fillPnlUsd).toBeCloseTo(before.fillPnlUsd, 9);
    await s.minute();
    expect(s.db.day('half-a')[0].minutesQuoted).toBe(before.minutesQuoted + 1);
  });

  it('books a fill whose money was not yet written when the process died', async () => {
    const s = setup();
    await s.book.tick();
    s.feed.tape.push({ tMs: s.db.now + 1000, price: 0.48, size: 150, takerSide: 'SELL' }, { tMs: s.db.now + 2000, price: 0.52, size: 150, takerSide: 'BUY' });
    const real = s.db.conn.reducers;
    s.db.conn.reducers = new Proxy(real, { get: (t, n: string) => (n === 'accrueShadowDays' ? async () => Promise.reject(new Error('connection lost')) : Reflect.get(t, n)) });
    await expect(s.minute()).rejects.toThrow('connection lost');
    s.db.conn.reducers = real;
    s.state.book = s.open();
    await s.minute();
    expect(s.db.day('half-a')[0].fillPnlUsd).toBeCloseTo(4, 9);
  });

  it('carries inventory over midnight without counting its profit twice', async () => {
    const s = setup();
    s.db.now = Date.UTC(2026, 11, 21, 23, 50, 5);
    s.feed.since = s.db.now - MIN;
    await s.book.tick();
    s.feed.tape.push({ tMs: s.db.now + 1000, price: 0.48, size: 150, takerSide: 'SELL' });
    await s.minute(9);
    // nothing rests through midnight
    expect([...s.db.quotes.values()].some(q => q.status === 'open')).toBe(false);
    await s.minute(3);
    s.feed.setMid(s.db.now, 0.55, 0.04);
    await s.minute(2);
    const days = s.db.day('half-a').sort((a, b) => a.utcDay - b.utcDay);
    expect(days).toHaveLength(2);
    expect(days[0].inventoryMarkUsd).toBeCloseTo(100 * (0.49 - 0.48), 9);
    // 100 shares bought at 0.48, bid now 0.51: three dollars in all, and the report says so
    expect(days[1]).toMatchObject({ fillPnlUsd: 0, inventoryShares: 100 });
    expect(days[1].inventoryMarkUsd).toBeCloseTo(3, 9);
    const r = shadowReport(s.db.conn as any).find(x => x.policy === 'half-a')!;
    expect(r.netUsd).toBeCloseTo(days[0].rewardUsd + days[1].rewardUsd + 3, 9);
  });

  it('settles inventory once when the market resolves', async () => {
    const m = { current: market() };
    const s = setup(m);
    await s.book.tick();
    s.feed.tape.push({ tMs: s.db.now + 1000, price: 0.48, size: 150, takerSide: 'SELL' });
    await s.minute();
    m.current = market({ active: false, closed: true, resolvedYes: 0 });
    await s.minute(12);
    const [d] = s.db.day('half-a');
    expect(d.inventoryShares).toBe(0);
    expect(d.inventoryMarkUsd).toBe(0);
    expect(d.fillPnlUsd).toBeCloseTo(-48, 9);
    expect([...s.db.quotes.values()].some(q => q.status === 'open')).toBe(false);
  });

  it("leaves another strategy's held bid alone, on its own markets and on others", async () => {
    const { db, book, minute } = setup();
    for (const conditionId of [ID, '0xelsewhere']) {
      db.quotes.set(`premium-no:${conditionId}`, { ref: `premium-no:${conditionId}`, policy: 'premium-no', conditionId, outcome: 'NO', side: 'BUY', price: 0.3, size: 10, queueAhead: 5, filledShares: 0, status: 'open', placedAt: tsFromMs(db.now - MIN), updatedAt: tsFromMs(db.now - MIN) });
    }
    await book.tick();
    await minute();
    expect(db.list('premium-no').map(q => q.status)).toEqual(['open', 'open']);
  });

  it('writes to the shadow tables and nowhere else', async () => {
    const s = setup();
    await s.book.tick();
    s.feed.tape.push({ tMs: s.db.now + 1000, price: 0.4, size: 5000, takerSide: 'SELL' });
    await s.minute(40);
    expect(new Set(s.db.calls)).toEqual(new Set(['insertShadowQuotes', 'updateShadowQuotes', 'accrueShadowDays', 'scoreShadowQuotes']));
    // the cap holds: one policy never carries more than its limit in one market
    for (const d of s.db.days.values()) expect(Math.abs(d.inventoryShares)).toBeLessThanOrEqual(1000 + 1e-6);
    expect(msFromTs(tsFromMs(NOON))).toBe(NOON);
  });
});

describe('chooseMarkets', () => {
  const opp = (conditionId: string, score: number, o = {}) => ({ kind: 'reward', conditionId, ok: true, score, ...o });
  it('keeps what is held and what was quoted today, then fills up from the best', () => {
    const days = [
      { utcDay: 9, conditionId: 'held', inventoryShares: -5 },
      { utcDay: 9, conditionId: 'gone', inventoryShares: 0 },
      { utcDay: 10, conditionId: 'today', inventoryShares: 0 },
      { utcDay: 8, conditionId: 'closed', inventoryShares: 7 },
      { utcDay: 9, conditionId: 'closed', inventoryShares: 0 },
    ];
    const opps = [opp('b', 2), opp('a', 3), opp('bad', 9, { ok: false }), opp('carry', 9, { kind: 'carry' }), opp('c', 1)];
    expect(chooseMarkets(opps, days, 10, 4)).toEqual(['held', 'today', 'a', 'b']);
  });
});
