// The carry playbook end to end with a faked database and venue: who may trade
// it, what evidence it needs, how much one mistake can cost, and when a
// position is given up before its resolution.
import { edgeRow } from '@midas/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CARRY_FLOOR, carryEdge, carryIdea, clusterKeys, exitCarry, headlinesFor, scanGammaPage, scanStructural, tradeCarry, type CarryIdea } from '../src/intel/structural';
import type { Conn } from '../src/stdb';
import { polymarket } from '../src/venues/polymarket';
import { decideCtx, task } from './helpers/decide-ctx';

const DAY = 86_400_000;
const stamp = (ms: number) => ({ microsSinceUnixEpoch: BigInt(Math.round(ms)) * 1000n });

/** A Gamma row: a favourite at 97¢, free of fees, 20 days from its end. */
const row = (id: string, o: Record<string, unknown> = {}) => ({
  id, conditionId: `0x${id}`, question: `Will the ${id} accord hold?`, slug: id, clobTokenIds: `["y${id}","n${id}"]`, outcomes: '["Yes","No"]', outcomePrices: '["0.97","0.03"]',
  active: true, closed: false, acceptingOrders: true, endDate: new Date(Date.now() + 20 * DAY).toISOString(), bestBid: 0.965, bestAsk: 0.97, feesEnabled: false,
  volume24hr: 1000, liquidity: 1000, events: [{ id: `ev-${id}` }], tags: [{ label: 'Politics' }, { label: `Place${id}` }], ...o,
});

const scanned = (raw: Record<string, unknown>) => scanGammaPage([raw], Date.now())[0];
const ideaOf = (raw: Record<string, unknown>, edge = 0.005): CarryIdea => carryIdea(scanned(raw), edge)!;

type Quote = { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] };
const quote = (bid: number, ask: number, size = 50_000): Quote => ({ bids: [{ price: bid, size }], asks: [{ price: ask, size }] });

/** An engine whose market table, books and accounting behave like the real ones. */
function carryCtx(o: { risk?: Record<string, unknown>; session?: Record<string, unknown>; orders?: any[]; news?: any[]; runs?: any[]; score?: number | 'down'; books?: Record<string, Quote> } = {}) {
  const f = decideCtx({ risk: { strategy: 'carry', ...o.risk }, session: o.session, orders: o.orders });
  const { ctx } = f;
  const books: Record<string, Quote> = { ...o.books };
  const markets = new Map<string, any>();
  const clusters = new Map<string, string[]>();
  const asked: string[] = [];
  const add = (m: any) => markets.set(m.conditionId, { ...m, resolved: false });
  ctx.conn.db.session.iter = () => [f.session];
  ctx.conn.db.newsItem.iter = () => o.news ?? [];
  ctx.conn.db.backtestRun.iter = () => o.runs ?? [];
  ctx.conn.reducers.upsertMarkets = async ({ markets: ms }: any) => ms.forEach(add);
  ctx.conn.reducers.replaceOpportunities = async () => {};
  ctx.conn.reducers.bookFill = async ({ fill: x }: any) => {
    const pos = f.positions.find(p => !p.closed && p.conditionId === x.conditionId && p.outcome === x.outcome);
    f.session.cashUsd += x.side === 'BUY' ? -(x.shares * x.price + x.fee) : x.shares * x.price - x.fee;
    if (x.side === 'BUY') f.positions.push({ conditionId: x.conditionId, outcome: x.outcome, shares: x.shares, costUsd: x.shares * x.price + x.fee, markPrice: x.price, closed: false, strategy: x.strategy });
    else if (pos && (pos.shares -= x.shares) <= 1e-6) pos.closed = true;
  };
  ctx.hub.market = (cid: string) => markets.get(cid);
  ctx.hub.freshBook = async (cid: string) => books[cid];
  ctx.reflexes = {
    def: () => ({ threshold: 0.3 }),
    fire: async (_k: string[], state: any) => {
      asked.push(state.text);
      if (o.score === 'down') throw new Error('provider down');
      return { 'carry.settled': { prob: o.score ?? 0.05 } };
    },
  };
  vi.spyOn(polymarket, 'getBook').mockImplementation(async m => ({ ...(books[m.conditionId] ?? quote(0.965, 0.97)), tsMs: Date.now(), minOrderSize: 5 }));
  /** put an open position into the book, as an earlier scan would have */
  const hold = (raw: Record<string, unknown>, p: Record<string, unknown> = {}) => {
    const s = scanned(raw);
    add(s.market);
    clusters.set(s.market.conditionId, s.cluster);
    const pos = { conditionId: s.market.conditionId, outcome: 'YES', shares: 10, costUsd: 9.7, markPrice: 0.97, closed: false, strategy: 'carry', ...p };
    f.positions.push(pos);
    return pos;
  };
  const trade = (raw: Record<string, unknown>, edge?: number) => tradeCarry(ctx, 1n, ideaOf(raw, edge), clusters);
  return { ...f, books, markets, clusters, asked, hold, trade };
}

const run = (detail: unknown) => ({ strategy: 'carry', detail: JSON.stringify(detail), createdAt: stamp(Date.now()) });
const measured = (low: number, edge = low + 0.01) => ({ n: 400, events: 120, edge, low, high: edge + 0.01 });
const connWith = (...runs: unknown[]) => ({ db: { backtestRun: { iter: () => runs } } }) as unknown as Conn;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the edge carry may assume', () => {
  it('is the configured prior only while no backtest is stored', () => {
    expect(carryEdge(connWith(), 'politics')).toMatchObject({ edge: 0.005 });
    expect(carryEdge(connWith(), 'politics').source).toContain('assumed');
  });

  it('is the lower bound of the category, never the point estimate', () => {
    const conn = connWith(run({ nonSports: measured(-0.0091, 0.0033), byCategory: { weather: measured(0.012, 0.02) } }));
    expect(carryEdge(conn, 'weather').edge).toBe(0.012);
    // a category the backtest did not meet falls back on what it measured overall, not on the prior
    expect(carryEdge(conn, 'tech').edge).toBe(-0.0091);
    expect(carryEdge(connWith(run({})), 'tech').edge).toBe(0);
  });

  it('does not take a lucky handful of wins for an edge', () => {
    // every favourite won, bought at the cheapest price in the band
    const wins = (events: number) => edgeRow(Array.from({ length: events * 3 }, (_, i) => ({ event: `e${i % events}`, category: 'tech', ask: 0.95, payout: 1, feeRate: 0, daysHeld: 5 }) as any));
    const low = (events: number) => carryEdge(connWith(run({ byCategory: { tech: wins(events) } })), 'tech').edge;
    expect(low(1)).toBeLessThan(0);
    expect(low(20)).toBeLessThan(0);
    expect(low(70)).toBeLessThan(0);
    expect(low(200)).toBeGreaterThan(0.005);
  });

  it('skips a category without a proven edge, even with no fee', () => {
    const idea = carryIdea(scanned(row('a')), -0.0091, 'measured')!;
    expect(idea.ok).toBe(false);
    expect(idea.reasons[0]).toBe('no edge in politics: -0.91 points, measured');
    expect(carryIdea(scanned(row('a')), 0)!.ok).toBe(false);
  });

  it('buys a market with a fee only when the measured edge covers fee and margin', () => {
    const fee = row('a', { feesEnabled: true, feeSchedule: { rate: 0.05 } });
    // the fee at 97¢ is 0.05 × 0.97 × 0.03 = 0.15 points; the screen wants 0.5 on top
    expect(ideaOf(fee, 0.005).ok).toBe(false);
    expect(ideaOf(fee, 0.0063).ok).toBe(false);
    expect(ideaOf(fee, 0.0067).ok).toBe(true);
  });
});

describe('clusters', () => {
  const linked = (a: Record<string, unknown>, b: Record<string, unknown>) => clusterKeys(a).some(k => clusterKeys(b).includes(k));
  const tags = (...labels: string[]) => labels.map(label => ({ label }));

  it('joins one conflict across events by the words of its tags', () => {
    const ceasefire = row('a', { tags: tags('Geopolitics', 'Iran Ceasefire') });
    expect(linked(ceasefire, row('b', { tags: tags('World', 'U.S. x Iran') }))).toBe(true);
    expect(linked(ceasefire, row('c', { tags: tags('World', 'Ukraine Map') }))).toBe(false);
  });

  it('joins a series, and markets that move together, but not everything under one topic', () => {
    expect(linked(row('a', { events: [{ id: '1', seriesSlug: 'fomc' }] }), row('b', { events: [{ id: '2', series: [{ slug: 'fomc' }] }] }))).toBe(true);
    expect(linked(row('a', { tags: tags('Crypto', 'Bitcoin') }), row('b', { tags: tags('Crypto', 'Ethereum') }))).toBe(true);
    const listing = ['Politics', 'World', 'Hit Price', 'Ends Dec 31', 'Recurring', 'Hide From New', 'Earn 5%'];
    expect(linked(row('a', { tags: tags(...listing) }), row('b', { tags: tags(...listing) }))).toBe(false);
  });
});

describe('who may trade carry', () => {
  it('buys on paper for a session that asked for carry, and records why', async () => {
    const f = carryCtx();
    expect(await f.trade(row('a'))).toBe('bought');
    expect(f.positions).toHaveLength(1);
    expect(f.positions[0]).toMatchObject({ conditionId: '0xa', outcome: 'YES', strategy: 'carry' });
    expect(f.orders[0]).toMatchObject({ mode: 'paper', side: 'BUY', decisionRef: 'carry:0xa:1' });
    expect(f.decisions).toHaveLength(1);
    expect(f.decisions[0]).toMatchObject({ ref: 'carry:0xa:1', strategy: 'carry', action: 'BUY_YES', verdict: 'approved' });
    expect(f.decisions[0].reasons.join(' | ')).toMatch(/edge 0\.50 points in politics: assumed/);
  });

  it('never trades a live session', async () => {
    const place = vi.spyOn(polymarket, 'placeOrder');
    const f = carryCtx({ session: { mode: 'live', liveApproved: true } });
    expect(await f.trade(row('a'))).toBe('carry is paper-only');
    f.hold(row('b'));
    f.books['0xb'] = quote(0.4, 0.42);
    // carry leaves the position alone itself; the executor's live gate is a second lock, not this one
    const looked = vi.spyOn(f.ctx.hub, 'freshBook');
    expect(await exitCarry(f.ctx, new Map([['0xb', { disputed: true, cluster: [] }]]))).toBe(0);
    expect(looked).not.toHaveBeenCalled();
    expect(f.orders).toHaveLength(0);
    expect(f.decisions).toHaveLength(0);
    expect(place).not.toHaveBeenCalled();
  });

  it('refuses every other strategy setting and a session that is not running', async () => {
    for (const strategy of ['both', 'reaction', 'value', 'arb', '']) {
      const f = carryCtx({ risk: { strategy } });
      expect(await f.trade(row('a'))).toBe('session not running carry');
      expect(f.orders).toHaveLength(0);
    }
    for (const status of ['paused', 'stopped', 'killed']) expect(await carryCtx({ session: { status } }).trade(row('a'))).toBe('session not running carry');
  });

  it('refuses sports, disputed markets and anything else the screen turned down', async () => {
    const f = carryCtx();
    expect(await f.trade(row('a', { tags: [{ label: 'Sports' }, { label: 'Golf' }] }))).toContain('sports');
    expect(await f.trade(row('b', { umaResolutionStatuses: '["proposed", "disputed"]' }))).toContain('disputed');
    expect(await f.trade(row('c'), -0.009)).toContain('no edge');
    expect(f.orders).toHaveLength(0);
  });
});

describe('the fresh book decides', () => {
  const refused = async (book: Quote) => {
    const f = carryCtx({ books: { '0xa': book } });
    const why = await f.trade(row('a'));
    expect(f.orders).toHaveLength(0);
    expect(f.decisions).toHaveLength(0);
    return why;
  };

  it('screens the price again on the book fetched for the order', async () => {
    expect(await refused(quote(0.99, 0.995))).toMatch(/^fresh book: price 0\.995 outside/);
    expect(await refused(quote(0.9, 0.92))).toMatch(/^fresh book: price 0\.92 outside/);
    expect(await refused({ bids: [], asks: [{ price: 0.97, size: 100 }] })).toBe('one-sided book');
    expect(await refused({ bids: [{ price: 0.96, size: 100 }], asks: [] })).toBe('one-sided book');
    expect(await refused(quote(0.9, 0.97))).toContain('spread');
  });

  it('passes the ordinary gates: halt, breaker, position count', async () => {
    const halted = carryCtx();
    halted.ctx.conn.db.globalFlag.key.find = () => ({ value: 'true' });
    expect(await halted.trade(row('a'))).toContain('global halt');
    expect(await carryCtx({ session: { equityUsd: 800 } }).trade(row('a'))).toContain('circuit breaker');
    expect(await carryCtx({ risk: { maxOpenPositions: 0 } }).trade(row('a'))).toContain('max open positions');
  });
});

describe('the price a carry trade is screened on', () => {
  it('may not be two minutes old', async () => {
    const f = carryCtx();
    vi.spyOn(polymarket, 'getBook').mockImplementation(async () => ({ ...quote(0.965, 0.97), tsMs: Date.now() - 120_000, minOrderSize: 5 }));
    expect(await f.trade(row('a'))).toBe('stale price (120s old)');
    expect(f.orders).toHaveLength(0);
  });
});

describe('one bet at a time', () => {
  it('holds one position per market and per event', async () => {
    const f = carryCtx();
    f.hold(row('a', { events: [{ id: 'truce' }] }));
    expect(await f.trade(row('a'))).toBe('already held');
    expect(await f.trade(row('b', { events: [{ id: 'truce' }] }))).toBe('event already held');
    expect(await f.trade(row('c'))).toBe('bought');
  });

  it('refuses the same conflict under another event, and takes an unrelated one', async () => {
    const f = carryCtx();
    f.hold(row('a', { tags: [{ label: 'Iran Ceasefire' }] }));
    expect(await f.trade(row('b', { tags: [{ label: 'U.S. x Iran' }] }))).toBe('cluster already held: tag:iran');
    expect(await f.trade(row('c', { tags: [{ label: 'Cuba' }] }))).toBe('bought');
  });

  it('fails closed when it cannot tell what a market is related to', async () => {
    const f = carryCtx();
    const bare = row('b', { tags: [], events: [] });
    expect(await f.trade(bare)).toBe('bought');
    expect(await f.trade(row('c'))).toBe('cluster unknown: a held market could not be looked up');
    const g = carryCtx();
    g.hold(row('a'));
    expect(await g.trade(bare)).toMatch(/^cluster unknown: the market has no tags/);
  });

  it('counts only carry positions as carry bets', async () => {
    const f = carryCtx();
    f.hold(row('a', { events: [{ id: 'truce' }] }), { strategy: 'value' });
    expect(await f.trade(row('b', { events: [{ id: 'truce' }] }))).toBe('bought');
  });

  it('buys once per market and session, however often the task runs', async () => {
    const f = carryCtx();
    expect(await f.trade(row('a'))).toBe('bought');
    expect(await f.trade(row('a'))).toBe('already traded');
    // nor again after the position is gone: a disputed market must not be bought back
    f.positions[0].closed = true;
    expect(await f.trade(row('a'))).toBe('already traded');
    expect(f.orders).toHaveLength(1);
    // an order that filled nothing is not a purchase
    const g = carryCtx({ orders: [{ status: 'cancelled', side: 'BUY', decisionRef: 'carry:0xa:1', filledSize: 0, size: 10, price: 0.97, conditionId: '0xa', strategy: '' }] });
    expect(await g.trade(row('a'))).toBe('bought');
  });

  it('serializes two scans that reach the same session together', async () => {
    const f = carryCtx();
    const same = { tags: [{ label: 'Iran' }] };
    f.clusters.set('0xa', clusterKeys(row('a', same)));
    f.clusters.set('0xb', clusterKeys(row('b', same)));
    const out = await Promise.all([f.trade(row('a', same)), f.trade(row('b', same))]);
    expect(out).toEqual(['bought', 'cluster already held: tag:iran']);
  });
});

describe('what one position can lose', () => {
  it('is at most 1% of equity, fee and a walk up the book included', async () => {
    for (const equity of [1_000, 100_000]) {
      const f = carryCtx({ session: { cashUsd: equity, equityUsd: equity, peakEquityUsd: equity, dayStartEquityUsd: equity } });
      f.books['0xa'] = { bids: [{ price: 0.955, size: 1e6 }], asks: [{ price: 0.96, size: 5 }, { price: 0.965, size: 1e6 }] };
      expect(await f.trade(row('a', { feesEnabled: true, feeSchedule: { rate: 0.05 } }), 0.02)).toBe('bought');
      expect(f.positions[0].costUsd).toBeLessThanOrEqual(0.01 * equity);
      expect(f.positions[0].costUsd).toBeGreaterThan(0.008 * equity);
    }
  });

  it('follows a smaller position limit, and the 1% cap holds against a larger one', async () => {
    const small = carryCtx({ risk: { maxPositionPct: 0.006 } });
    await small.trade(row('a'));
    expect(small.positions[0].costUsd).toBeLessThanOrEqual(6);
    const large = carryCtx({ risk: { maxPositionPct: 0.2 } });
    await large.trade(row('a'));
    expect(large.positions[0].costUsd).toBeLessThanOrEqual(10);
  });

  it("stays inside the session's carry budget", async () => {
    const strategyCaps = [{ strategy: 'carry', maxPct: 0.015 }];
    const room = carryCtx({ session: { strategyCaps } });
    room.hold(row('b'), { costUsd: 8, shares: 8, markPrice: 1 });
    expect(await room.trade(row('a'))).toBe('bought');
    expect(room.positions[1].costUsd).toBeLessThanOrEqual(7);
    const full = carryCtx({ session: { strategyCaps } });
    full.hold(row('b'), { costUsd: 15 });
    expect(await full.trade(row('a'))).toContain('strategy budget: carry');
    expect(full.orders).toHaveLength(0);
  });

  it('counts resting orders as spent', async () => {
    const orders = [{ status: 'open', side: 'BUY', conditionId: '0xother', size: 1994, filledSize: 0, price: 0.5, strategy: 'value' }];
    const risk = { maxGrossExposurePct: 1 };
    expect(await carryCtx({ risk, orders }).trade(row('a'))).toBe('size under the minimum order');
    // room under the exposure limit, but the cash is promised to the resting order
    const rich = { equityUsd: 2000, peakEquityUsd: 2000, dayStartEquityUsd: 2000 };
    expect(await carryCtx({ risk, orders, session: rich }).trade(row('a'))).toBe('size under the minimum order');
    // and cash to spare, but no room under the limit
    const tight = { cashUsd: 5000 };
    expect(await carryCtx({ risk, orders, session: tight }).trade(row('a'))).toBe('size under the minimum order');
  });

  it('refuses a size under the minimum order, and takes at most a fifth of the depth', async () => {
    expect(await carryCtx({ session: { cashUsd: 400, equityUsd: 400, peakEquityUsd: 400, dayStartEquityUsd: 400 } }).trade(row('a'))).toBe('size under the minimum order');
    expect(await carryCtx({ books: { '0xa': quote(0.965, 0.97, 20) } }).trade(row('a'))).toBe('size under the minimum order');
    const thin = carryCtx({ books: { '0xa': quote(0.965, 0.97, 40) } });
    expect(await thin.trade(row('a'))).toBe('bought');
    expect(thin.positions[0].shares).toBe(8);
  });
});

describe('contested results', () => {
  const news = (title: string, o: Record<string, unknown> = {}) => ({ title, marketIds: [], publishedAt: stamp(Date.now() - 3_600_000), ...o });
  const accord = row('a', { question: 'Will the Geneva accord hold?' });

  it('vetoes a buy when the reflex answers above its threshold', async () => {
    const f = carryCtx({ score: 0.7, news: [news('Geneva accord collapses as envoys walk out')] });
    expect(await f.trade(accord)).toMatch(/^vetoed: news contests the result: p=0\.70/);
    expect(f.asked[0]).toContain('Geneva accord collapses');
    expect(f.orders).toHaveLength(0);
  });

  it('buys under the threshold and writes the score down', async () => {
    const f = carryCtx({ score: 0.1, news: [news('Geneva accord marks first month')] });
    expect(await f.trade(accord)).toBe('bought');
    expect(f.decisions[0].reasons.join(' | ')).toContain('p=0.10 on 1 headline(s)');
  });

  it('does not veto without an answer, and says that nothing was checked', async () => {
    const down = carryCtx({ score: 'down', news: [news('Geneva accord marks first month')] });
    expect(await down.trade(accord)).toBe('bought');
    expect(down.decisions[0].reasons.join(' | ')).toContain('gave no answer');
    const quiet = carryCtx({ score: 0.9 });
    expect(await quiet.trade(accord)).toBe('bought');
    expect(quiet.asked).toHaveLength(0);
    expect(quiet.decisions[0].reasons.join(' | ')).toContain('no recent headlines');
  });

  it('asks only about headlines that concern the market', () => {
    const { ctx } = carryCtx({
      news: [
        news('Geneva hotel prices rise', { publishedAt: stamp(Date.now() - 1) }),
        news('Older: Geneva accord signed', { publishedAt: stamp(Date.now() - 2 * DAY) }),
        news('Envoys leave talks', { marketIds: ['0xa'] }),
        news('Geneva accord history', { publishedAt: stamp(Date.now() - 5 * DAY) }),
      ],
    });
    expect(headlinesFor(ctx, { conditionId: '0xa', question: 'Will the Geneva accord hold?' })).toEqual(['Envoys leave talks', 'Older: Geneva accord signed']);
  });
});

describe('leaving before the resolution', () => {
  const calm = { disputed: false, cluster: [] };

  it('sells a position whose market becomes disputed, and records why', async () => {
    const f = carryCtx();
    const pos = f.hold(row('a'));
    f.books['0xa'] = quote(0.9, 0.93);
    expect(await exitCarry(f.ctx, new Map([['0xa', { disputed: true, cluster: [] }]]))).toBe(1);
    expect(f.orders[0]).toMatchObject({ side: 'SELL', size: 10, status: 'filled', avgFillPrice: 0.9 });
    expect(f.orders[0].note).toContain('resolution disputed');
    expect(pos.closed).toBe(true);
  });

  it('sells a favourite that is offered under the floor', async () => {
    const f = carryCtx();
    f.hold(row('a'));
    f.books['0xa'] = quote(CARRY_FLOOR - 0.03, CARRY_FLOOR - 0.01);
    expect(await exitCarry(f.ctx, new Map([['0xa', calm]]))).toBe(1);
    expect(f.orders[0].note).toContain('offered at 0.840, under the 0.85 floor');
  });

  it('holds at the floor, on a pulled bid, and with no book at all', async () => {
    for (const book of [quote(0.83, CARRY_FLOOR), quote(0.02, 0.97), { bids: [{ price: 0.5, size: 10 }], asks: [] }, undefined]) {
      const f = carryCtx({ books: book ? { '0xa': book } : {} });
      f.hold(row('a'));
      expect(await exitCarry(f.ctx, new Map([['0xa', calm]]))).toBe(0);
      expect(f.orders).toHaveLength(0);
    }
  });

  it('keeps trying while nobody bids for a disputed position', async () => {
    const f = carryCtx({ books: { '0xa': { bids: [], asks: [{ price: 0.9, size: 10 }] } } });
    f.hold(row('a'));
    const facts = new Map([['0xa', { disputed: true, cluster: [] }]]);
    expect(await exitCarry(f.ctx, facts)).toBe(0);
    f.books['0xa'] = quote(0.88, 0.9);
    expect(await exitCarry(f.ctx, facts)).toBe(1);
  });

  it('still watches the price when the venue will not say whether a market is disputed', async () => {
    const f = carryCtx({ books: { '0xa': quote(0.5, 0.52) } });
    f.hold(row('a'));
    expect(await exitCarry(f.ctx, new Map())).toBe(1);
  });

  it('leaves other strategies and resolved markets alone, and exits a paused or repurposed session', async () => {
    const f = carryCtx({ session: { status: 'paused' }, risk: { strategy: 'value' }, books: { '0xa': quote(0.5, 0.52), '0xb': quote(0.5, 0.52), '0xc': quote(0.5, 0.52) } });
    f.hold(row('a'), { strategy: 'value' });
    f.hold(row('b'));
    f.markets.get('0xb').resolved = true;
    f.hold(row('c'));
    expect(await exitCarry(f.ctx, new Map())).toBe(1);
    expect(f.orders.map(o => o.conditionId)).toEqual(['0xc']);
  });
});

describe('a whole scan', () => {
  /** Gamma: the listing for a scan, the named rows for a lookup of held markets. */
  function gamma(rows: ReturnType<typeof row>[]) {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      const ids = [...url.matchAll(/condition_ids=([^&]+)/g)].map(m => m[1]);
      const body = ids.length === 0 ? rows : url.includes('closed=true') ? [] : rows.filter(r => ids.includes(r.conditionId));
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    return urls;
  }
  const iran = (id: string, bid = 0.965) => row(id, { bestBid: bid, bestAsk: bid + 0.005, tags: [{ label: 'Iran' }] });

  it('ends with one position per cluster, and asks Gamma for the tags that takes', async () => {
    const urls = gamma([iran('a'), iran('b'), row('c'), row('d')]);
    const f = carryCtx();
    const { result } = await scanStructural(f.ctx, task, {});
    expect(result).toMatchObject({ carryOk: 4, bought: 3, exits: 0 });
    expect(f.positions.map(p => p.conditionId)).toEqual(['0xa', '0xc', '0xd']);
    expect(urls.every(u => u.includes('include_tag=true'))).toBe(true);
    // the next scan learns the clusters of what is held from the venue, not from memory
    expect((await scanStructural(f.ctx, task, {})).result).toMatchObject({ bought: 0 });
    expect(f.positions).toHaveLength(3);
  });

  it('buys nothing once a backtest is stored that shows no edge', async () => {
    gamma([row('a'), row('b')]);
    const f = carryCtx({ runs: [run({ nonSports: measured(-0.0091, 0.0033), byCategory: { politics: measured(-0.048, -0.0082) } })] });
    expect((await scanStructural(f.ctx, task, {})).result).toMatchObject({ carries: 2, carryOk: 0, bought: 0 });
    expect(f.orders).toHaveLength(0);
  });

  it('sells on a new dispute and does not buy the market back', async () => {
    const rows = [row('a')];
    gamma(rows);
    const f = carryCtx({ books: { '0xa': quote(0.965, 0.97) } });
    expect((await scanStructural(f.ctx, task, {})).result).toMatchObject({ bought: 1 });
    rows[0] = row('a', { umaResolutionStatus: 'disputed' });
    expect((await scanStructural(f.ctx, task, {})).result).toMatchObject({ exits: 1, bought: 0 });
    rows[0] = row('a');
    expect((await scanStructural(f.ctx, task, {})).result).toMatchObject({ exits: 0, bought: 0 });
    expect(f.positions.every(p => p.closed)).toBe(true);
  });

  it('exits even when the market listing fails', async () => {
    vi.stubGlobal('fetch', async () => new Response('down', { status: 500 }));
    const f = carryCtx({ books: { '0xa': quote(0.5, 0.52) } });
    f.hold(row('a'));
    await expect(scanStructural(f.ctx, task, {})).rejects.toThrow();
    expect(f.orders[0]).toMatchObject({ side: 'SELL', status: 'filled' });
  });
});
