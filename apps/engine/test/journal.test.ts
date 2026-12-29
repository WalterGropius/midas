// The execution journal, the thesis check on value positions and the scoring
// of decisions, run through the real portfolio loop and task handler with an
// in-memory ledger that books fills the way the reducers do.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineCtx } from '../src/ctx';
import { scoreDecisions } from '../src/learn/decision-score';
import { buildReportData, renderReport } from '../src/report';
import { execute } from '../src/trade/executor';
import { markAll } from '../src/trade/portfolio';
import { tsFromMs } from '../src/util/time';
import { polymarket } from '../src/venues/polymarket';
import { RISK, task } from './helpers/decide-ctx';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 1, 12);
type Row = Record<string, any>;

const market = (o: Row = {}): Row => ({
  conditionId: '0xm', eventId: 'ev', question: 'Q?', slug: 'q', yesTokenId: 'y', noTokenId: 'n', tickSize: 0.01, minOrderSize: 5, feeRate: 0.05, active: true, resolved: false, outcomeYes: undefined, ...o,
});

function world(o: { markets?: Row[]; signals?: Row[]; decisions?: Row[] } = {}) {
  const t: Record<string, Row[]> = {
    session: [{ id: 1n, name: 's', status: 'running', mode: 'paper', cashUsd: 1000, equityUsd: 1000, bankrollUsd: 1000, feesPaidUsd: 0, peakEquityUsd: 1000, dayStartEquityUsd: 1000, statusReason: '', strategyCaps: [], risk: RISK }],
    market: o.markets ?? [market()], signal: o.signals ?? [], decision: o.decisions ?? [],
    position: [], tradeOrder: [], decisionScore: [], priceBar: [],
  };
  const quote = { bid: 0.49, ask: 0.51 };
  const db = new Proxy({}, {
    get: (_x, name: string) => {
      const rows = (t[name] ??= []);
      const by = (k: string) => ({ find: (v: unknown) => rows.find(r => r[k] === v), filter: (v: unknown) => rows.filter(r => r[k] === v) });
      return { iter: () => [...rows].values(), id: by('id'), ref: by('ref'), key: by('key'), sessionId: by('sessionId'), conditionId: by('conditionId'), decisionRef: by('decisionRef') };
    },
  });
  const now = () => tsFromMs(Date.now());
  const reducers = {
    upsertOrders: async ({ orders }: Row) => {
      for (const x of orders) {
        const old = t.tradeOrder.find(r => r.ref === x.ref);
        if (old) Object.assign(old, x, { updatedAt: now() });
        else t.tradeOrder.push({ ...x, createdAt: now(), updatedAt: now() });
      }
    },
    bookFill: async ({ fill: f }: Row) => {
      const p = t.position.find(x => !x.closed && x.conditionId === f.conditionId && x.outcome === f.outcome);
      if (f.side === 'BUY') t.position.push({ ...f, id: BigInt(t.position.length + 1), avgPrice: f.price, costUsd: f.shares * f.price + f.fee, markPrice: f.price, closed: false, mode: 'paper', eventId: 'ev', realizedPnlUsd: 0, openedAt: now(), updatedAt: now() });
      else if (p) {
        const pnl = f.shares * f.price - f.fee - (p.costUsd * f.shares) / p.shares;
        const shares = p.shares - f.shares;
        Object.assign(p, { shares, closed: shares <= 1e-6, realizedPnlUsd: p.realizedPnlUsd + pnl, updatedAt: now() });
      }
    },
    markToMarket: async () => {},
    recordEquity: async () => {},
    recordDecisionScores: vi.fn(async ({ scores }: Row) => void t.decisionScore.push(...scores)),
  };
  const hub = {
    market: (id: string) => t.market.find(m => m.conditionId === id),
    venueMarket: (id: string) => t.market.find(m => m.conditionId === id),
    fresh: () => true,
    price: () => ({ ...quote, mid: (quote.bid + quote.ask) / 2, tsMs: Date.now() }),
    drainPrints: () => [],
    freshBook: async (_id: string, outcome: string) => {
      const [bid, ask] = outcome === 'YES' ? [quote.bid, quote.ask] : [1 - quote.ask, 1 - quote.bid];
      return { bids: [{ price: bid, size: 1000 }], asks: [{ price: ask, size: 1000 }] };
    },
    bars1m: (id: string, since = 0) => t.priceBar.filter(b => b.conditionId === id && b.tsMs >= since),
  };
  const ctx = { conn: { db, reducers }, hub, reflexes: { fireMany: async () => [] }, activity: () => {}, alerts: { send: async () => {} } } as unknown as EngineCtx;
  const buy = async (strategy: string, o: Row = {}) => {
    const outcome = o.outcome ?? 'YES';
    const book = await hub.freshBook('0xm', outcome);
    return execute(ctx, {
      session: t.session[0] as any, market: t.market[0] as any, outcome, side: 'BUY', size: 100, limitPrice: 0.55, orderType: 'FAK', postOnly: false, decisionRef: 'd', levels: book.asks,
      plan: { strategy, targetPrice: 0.9, stopPrice: 0, timeStopMs: 0, ...o.plan }, note: 'n',
    });
  };
  return { t, ctx, quote, reducers, buy };
}

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: T0 }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the execution journal', () => {
  it('records what an entry and a stop exit were decided on, and why', async () => {
    const w = world();
    await w.buy('reaction', { plan: { stopPrice: 0.4 } });
    vi.setSystemTime(T0 + 5 * MIN);
    Object.assign(w.quote, { bid: 0.37, ask: 0.39 });
    // the book moved again between the mark and the sale
    const book = w.ctx.hub.freshBook;
    w.ctx.hub.freshBook = (async (...a: Parameters<typeof book>) => ({ ...(await book(...a)), bids: [{ price: 0.35, size: 1000 }] })) as unknown as typeof book;
    await markAll(w.ctx);
    const [entry, exit] = w.t.tradeOrder;
    expect(entry).toMatchObject({ side: 'BUY', refPrice: 0.51, strategy: 'reaction', stopPrice: 0.4 });
    expect(entry.exitReason ?? '').toBe('');
    expect(exit).toMatchObject({ side: 'SELL', refPrice: 0.37, avgFillPrice: 0.35, exitReason: 'stop', strategy: 'reaction', stopPrice: 0.4, status: 'filled' });
    expect(w.t.position).toMatchObject([{ closed: true }]);

    const d = buildReportData(w.ctx.conn, Date.now());
    expect(d.extra.execution).toMatchObject({ kind: 'result', rows: [{ mode: 'paper', strategy: 'reaction', entries: 1, stops: 1, makerFills: 0 }] });
    expect(d.extra.exits.rows).toMatchObject([{ reason: 'stop', closed: 1, wins: 0 }]);
    const text = renderReport(d);
    expect(text).toContain('stops 1: filled 5.00 pts under the stop on average');
    expect(text).not.toMatch(/NaN|undefined|Infinity/);
  });

  it.each([
    ['target', { targetPrice: 0.45 }],
    ['time', { timeStopMs: T0 - MIN }],
  ])('tells a %s exit from the others', async (reason, plan) => {
    const w = world();
    await w.buy('reaction', { plan });
    await markAll(w.ctx);
    expect(w.t.tradeOrder[1]).toMatchObject({ exitReason: reason, refPrice: 0.49 });
  });

  it('calls a stopped session manual, and a settlement resolution without an order', async () => {
    const stopped = world();
    await stopped.buy('value');
    stopped.t.session[0].status = 'stopped';
    await markAll(stopped.ctx);
    expect(stopped.t.tradeOrder[1]).toMatchObject({ exitReason: 'manual' });

    const w = world();
    await w.buy('value');
    Object.assign(w.t.market[0], { resolved: true, outcomeYes: 1 });
    await markAll(w.ctx);
    expect(w.t.tradeOrder).toHaveLength(1);
    expect(buildReportData(w.ctx.conn, Date.now()).extra.exits.rows).toMatchObject([{ reason: 'resolution', closed: 1, wins: 1 }]);
  });
});

describe('a value position whose thesis is gone', () => {
  const signal = (min: number, probYes: number, o: Row = {}) => ({ ref: `s${min}`, conditionId: '0xm', layer: 'swarm', confidence: 0.5, probYes, createdAt: tsFromMs(T0 + min * MIN), ...o });
  const run = async (signals: Row[], o: { outcome?: string; strategy?: string } = {}) => {
    vi.setSystemTime(T0);
    const w = world({ signals });
    await w.buy(o.strategy ?? 'value', { outcome: o.outcome });
    vi.setSystemTime(T0 + 120 * MIN);
    await markAll(w.ctx);
    return w.t.tradeOrder[1];
  };

  it('is sold once two forecasts half an hour apart turn against it', async () => {
    // a quarter of the weight on 10% pulls fair value to about 37%, against a bid of 49%
    expect(await run([signal(10, 0.1), signal(45, 0.1)])).toMatchObject({ side: 'SELL', exitReason: 'invalidated', refPrice: 0.49, filledSize: 100 });
    expect(await run([signal(10, 0.9), signal(45, 0.9)], { outcome: 'NO' })).toMatchObject({ outcome: 'NO', exitReason: 'invalidated' });
  });

  it('is kept on one bad forecast, a supporting one, or one from before the entry', async () => {
    expect(await run([signal(10, 0.1)])).toBeUndefined();
    expect(await run([signal(10, 0.1), signal(45, 0.1), signal(50, 0.8)])).toBeUndefined();
    expect(await run([signal(-40, 0.1), signal(10, 0.1)])).toBeUndefined();
    expect(await run([signal(10, 0.9), signal(45, 0.9)])).toBeUndefined();
  });

  it('is not argued down by headlines alone, and other strategies keep their own rules', async () => {
    expect(await run([signal(10, 0.1, { layer: 'reflex' }), signal(45, 0.1, { confidence: 0 }), signal(50, 0.1)])).toBeUndefined();
    for (const strategy of ['carry', 'arb', 'reaction']) expect(await run([signal(10, 0.1), signal(45, 0.1)], { strategy })).toBeUndefined();
  });
});

describe('scoring decisions', () => {
  const decision = (ref: string, o: Row = {}): Row => ({
    ref, sessionId: 1n, conditionId: '0xm', signalRef: ref, strategy: 'reaction', action: 'BUY_YES', verdict: 'rejected', status: 'skip', codes: ['news_stale'], attempt: 0,
    bestBid: 0.49, bestAsk: 0.51, targetPrice: 0.6, stopPrice: 0.4, timeStopMicros: BigInt(T0 + 30 * MIN) * 1000n, createdAt: tsFromMs(T0), ...o,
  });
  const bars = (closeAt: (min: number) => number, from = -5, to = 60) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ conditionId: '0xm', tsMs: T0 + (from + i) * MIN, ts: tsFromMs(T0 + (from + i) * MIN), close: closeAt(from + i) }));
  const later = (min: number) => vi.setSystemTime(T0 + min * MIN);
  const run = (w: ReturnType<typeof world>) => scoreDecisions(w.ctx, task, {});

  it('has nothing to do on an empty database', async () => {
    const w = world({ markets: [] });
    expect(await run(w)).toEqual({ result: { scored: 0, marketsLookedUp: 0 } });
    expect(w.reducers.recordDecisionScores).not.toHaveBeenCalled();
    expect(buildReportData(w.ctx.conn, Date.now()).extra.gates).toBeUndefined();
  });

  it('scores a reaction trade once, at its time stop, from prices after the decision', async () => {
    const w = world({ decisions: [decision('a'), decision('b', { action: 'BUY_NO', targetPrice: 0.9, stopPrice: 0.1 })] });
    // before the decision the price was past the target: that must not count
    w.t.priceBar = bars(m => (m < 0 ? 0.8 : m >= 30 ? 0.55 : 0.5));
    later(35);
    await run(w);
    expect(w.t.decisionScore).toEqual([]);
    later(45);
    await run(w);
    await run(w);
    expect(w.t.decisionScore.map(s => s.decisionRef)).toEqual(['a', 'b']);
    expect(w.t.decisionScore[0]).toMatchObject({ horizon: 'time', resolved: false, entryPrice: 0.51 });
    expect(w.t.decisionScore[0].exitPrice).toBeCloseTo(0.54, 12);
    // NO: bought at 1 − 0.49, sold at 1 − 0.55 less the half spread
    expect(w.t.decisionScore[1].entryPrice).toBeCloseTo(0.51, 12);
    expect(w.t.decisionScore[1].exitPrice).toBeCloseTo(0.44, 12);
    const d = buildReportData(w.ctx.conn, Date.now());
    expect(d.extra.gates).toMatchObject({ kind: 'estimate', rows: [{ code: 'news_stale', markets: 1, verdict: 'not enough evidence' }] });
    expect(renderReport(d)).toContain('(hypothetical, not a result) [estimate]');
  });

  it('asks the venue for a path it did not watch, and does not guess across a hole or ask twice', async () => {
    const w = world({ decisions: [decision('whole'), decision('holed', { conditionId: '0xh' })], markets: [market(), market({ conditionId: '0xh' })] });
    const ask = vi.spyOn(polymarket, 'priceHistory').mockImplementation(async m =>
      bars(() => 0.5).filter(b => m.conditionId === '0xm' || b.tsMs > T0 + 25 * MIN).map(b => ({ tMs: b.tsMs, p: b.close }))
    );
    later(60);
    await run(w);
    expect(w.t.decisionScore.map(s => s.decisionRef)).toEqual(['whole']);
    await run(w);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('leaves a path unscored that is too old to be found', async () => {
    const w = world({ decisions: [decision('old')] });
    const ask = vi.spyOn(polymarket, 'priceHistory').mockResolvedValue([]);
    later(4 * 24 * 60);
    await run(w);
    expect(ask).not.toHaveBeenCalled();
    expect(w.t.decisionScore).toEqual([]);
  });

  it('pays out a reaction trade whose market ended first', async () => {
    const w = world({ decisions: [decision('r')], markets: [market({ resolved: true, active: false, outcomeYes: 0 })] });
    vi.spyOn(polymarket, 'priceHistory').mockResolvedValue(bars(() => 0.5, 0, 12).map(b => ({ tMs: b.tsMs, p: b.close })));
    later(60);
    await run(w);
    expect(w.t.decisionScore).toMatchObject([{ horizon: 'resolution', resolved: true, exitPrice: 0 }]);
    expect(w.t.decisionScore[0].returnPerUsd).toBeCloseTo(-1, 12);
  });

  it('waits for the resolution of a value trade, and skips what it cannot price', async () => {
    const value = (ref: string, o: Row = {}) => decision(ref, { strategy: 'value', timeStopMicros: 0n, stopPrice: 0, ...o });
    const w = world({ decisions: [value('v'), value('n', { action: 'BUY_NO', verdict: 'approved', codes: [] }), value('before the snapshot', { bestBid: 0, bestAsk: 0 }), value('hold', { action: 'HOLD' }), value('basket', { action: 'BUY_YES_BASKET', strategy: 'arb' })] });
    w.t.priceBar = bars(() => 0.95);
    later(60);
    await run(w);
    expect(w.t.decisionScore).toEqual([]);
    Object.assign(w.t.market[0], { resolved: true, outcomeYes: 1 });
    await run(w);
    expect(w.t.decisionScore.map(s => [s.decisionRef, s.horizon, s.exitPrice])).toEqual([['v', 'resolution', 1], ['n', 'resolution', 0]]);
  });
});
