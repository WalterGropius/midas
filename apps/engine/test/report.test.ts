// The report is what the owner decides on, so the tests check the sums, and
// that an estimate can never read as a result.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { Alerts } from '../src/connectors/alerts';
import { startHttp } from '../src/connectors/http';
import { schedule } from '../src/ledger/scheduler';
import type { TaskInput } from '../src/ledger/types';
import { buildReportData, digest, digestDay, renderDigest, renderReport } from '../src/report';
import type { Conn } from '../src/stdb';

const NOW = Date.UTC(2026, 11, 21, 12);
const at = (minAgo: number) => ({ microsSinceUnixEpoch: BigInt(NOW - minAgo * 60_000) * 1000n });
const DAY = 1440;

/** A connection whose tables hold the given rows; any other table is empty. */
function fakeConn(tables: Record<string, any[]> = {}): Conn {
  const db = new Proxy({}, {
    get: (_t, name: string) => ({
      iter: () => (tables[name] ?? []).values(),
      key: { find: (k: string) => (tables[name] ?? []).find(r => r.key === k) },
      id: { find: (k: unknown) => (tables[name] ?? []).find(r => r.id === k) },
    }),
  });
  return { db } as unknown as Conn;
}

const position = (o: Record<string, unknown> = {}) => ({
  sessionId: 1n, conditionId: '0xa', outcome: 'YES', mode: 'paper', strategy: 'value', closed: true,
  shares: 0, markPrice: 0.5, costUsd: 0, realizedPnlUsd: 0, openedAt: at(3 * DAY), updatedAt: at(2 * DAY), ...o,
});

// readiness() keeps its answer for five minutes; every test gets its own hour
let hour = 0;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW + 3_600_000 * hour++ });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('report on an empty database', () => {
  it('has the fixed sections, no optional ones, and says so in words', () => {
    const d = buildReportData(fakeConn(), NOW);
    expect(d.positions.rows).toEqual([]);
    expect(d.readiness).toMatchObject({ ready: false, resolved: 0 });
    for (const k of ['reactionLag', 'shadow', 'backtests', 'bands', 'reflexes', 'feeds', 'equityOrders'] as const) expect(d[k]).toBeUndefined();
    const text = renderReport(d);
    expect(text).toContain('no positions yet');
    expect(text).toContain('0/300 resolved markets');
    expect(text).not.toMatch(/NaN|undefined|Infinity/);
    expect(renderDigest(d)).toContain('no trades yet');
    expect(renderDigest(d)).not.toMatch(/NaN|undefined|Infinity/);
  });
});

describe('results', () => {
  it('keeps modes and strategies apart, and open gains out of realized', () => {
    const d = buildReportData(fakeConn({
      position: [
        position({ realizedPnlUsd: 5 }),
        position({ realizedPnlUsd: -2, conditionId: '0xb', updatedAt: at(60) }),
        position({ closed: false, conditionId: '0xc', shares: 100, markPrice: 0.6, costUsd: 51, realizedPnlUsd: 1 }),
        position({ mode: 'live', realizedPnlUsd: 100 }),
      ],
    }), NOW);
    expect(d.positions.rows).toHaveLength(2);
    expect(d.positions.rows[1]).toEqual({
      mode: 'paper', strategy: 'value', closed: 2, wins: 1, realizedUsd: 4, open: 1, unrealizedUsd: 9, markets: 3, closedDay: 1, realizedDayUsd: -2,
    });
    const text = renderDigest(d);
    expect(text).toContain('Results, paper (after fees)\nLast 24 h: 1 closed, -$2.00\nAll time: 2 closed, $4.00; 1 open at $9.00');
    expect(text).toContain('Results, live');
  });

  it('puts reaction trades in buckets by news age at the decision', () => {
    const news = (id: bigint, publishedMinAgo: number) => ({ id, publishedAt: at(publishedMinAgo) });
    const signal = (ref: string, newsId: bigint) => ({ ref, newsId });
    const decision = (signalRef: string, conditionId: string, minAgo: number, o = {}) => ({ ref: `${signalRef}|${conditionId}|${minAgo}`, sessionId: 1n, conditionId, action: 'BUY_YES', strategy: 'reaction', verdict: 'approved', signalRef, createdAt: at(minAgo), ...o });
    const reaction = (conditionId: string, realizedPnlUsd: number, o = {}) => position({ strategy: 'reaction', conditionId, realizedPnlUsd, openedAt: at(100), ...o });
    const d = buildReportData(fakeConn({
      newsItem: [news(1n, 101.5), news(2n, 121), news(3n, 90)],
      signal: [signal('s1', 1n), signal('s2', 2n), signal('s3', 3n)],
      decision: [
        decision('s1', '0xa', 101),
        decision('s2', '0xb', 101),
        // an add half an hour later, a refusal and the other side must not date the entry
        decision('s1', '0xb', 70), decision('s1', '0xb', 100.5, { verdict: 'rejected' }), decision('s1', '0xb', 100.5, { action: 'BUY_NO' }),
        // published "after" the decision: the feed's clock is wrong
        decision('s3', '0xc', 101),
      ],
      position: [reaction('0xa', 3), reaction('0xb', -1), reaction('0xc', 2), reaction('0xd', 4), reaction('0xa', 50, { mode: 'live' }), position()],
    }), NOW);
    expect(d.reactionLag!.kind).toBe('result');
    expect(d.reactionLag!.rows.map(r => [r.bucket, r.closed, r.realizedUsd])).toEqual([['under 2 min', 1, 3], ['10–30 min', 1, -1], ['unknown', 2, 6]]);
  });

  it('measures how often prices landed inside the band, per model and horizon', () => {
    const band = (o: Record<string, unknown>) => ({ model: 'timesfm', horizonMin: 60, conditionId: '0xa', q10: 0.4, q90: 0.6, realized: 0.5, ...o });
    const d = buildReportData(fakeConn({
      pathBand: [band({}), band({ realized: 0.6 }), band({ realized: 0.61, conditionId: '0xb' }), band({ realized: undefined }), band({ model: 'naive', realized: undefined })],
    }), NOW);
    expect(d.bands!.rows).toHaveLength(1);
    expect(d.bands!.rows[0]).toMatchObject({ model: 'timesfm', scored: 3, markets: 2, waiting: 1 });
    expect(d.bands!.rows[0].coverage).toBeCloseTo(2 / 3, 9);
  });

  it('says why the recalibrated band does not set the gate yet', () => {
    const band = (o: Record<string, unknown>) => ({ model: 'logit-random-walk', horizonMin: 30, conditionId: '0xa', madeAtMin: 1000, q10: 0.4, q50: 0.5, q90: 0.6, priceAtMade: 0.5, realized: 0.58, ...o });
    const both = (o: Record<string, unknown>) => [band(o), band({ ...o, model: 'walk-adaptive', q10: 0.45, q90: 0.55 })];
    const d = buildReportData(fakeConn({
      market: [{ conditionId: '0xa', eventId: 'e' }, { conditionId: '0xb', eventId: 'e' }],
      bandScale: [{ model: 'walk-adaptive', horizonMin: 30, scale: 0.5, n: 2 }],
      pathBand: [...both({}), ...both({ conditionId: '0xb', realized: 0.5 })],
    }), NOW);
    expect(d.extra.adaptiveBand).toMatchObject({ kind: 'result', rows: [{ verdict: 'collecting', n: 2, markets: 2, events: 1, coverage: 0.5, naiveCoverage: 1, horizons: [{ horizonMin: 30, moved: 1, movedCoverage: 0, naiveMovedCoverage: 1 }] }] });
    expect(renderReport(d)).toMatch(/Recalibrated random-walk band[^]*collecting[^]*30 min {2}inside 50\.0% \(raw 100\.0%\)[^]*width now × 0\.50/);
  });

  it('does not show an untested reflex as a perfect one', () => {
    const reflex = (key: string, nResolved: number, brier: number) => ({ key, provider: 'jev', version: 1, nResolved, brier, hitRate: nResolved ? 0.7 : 0 });
    const d = buildReportData(fakeConn({
      reflex: [reflex('a', 0, 0), reflex('b', 50, 0.2), reflex('c', 0, 0)],
      // 'measured' rows are the scoreboard's later readings of a kept rewrite, not reverts
      evolutionTrial: [{ subject: 'reflex:a', decision: 'reverted' }, { subject: 'reflex:b', decision: 'kept' }, { subject: 'reflex:b', decision: 'measured' }, { subject: 'reflex:b', decision: 'measured' }, { subject: 'agent:1', decision: 'kept' }],
    }), NOW);
    expect(d.reflexes!.rows.map(r => [r.key, r.brier, r.trialsKept, r.trialsReverted])).toEqual([['a', undefined, 0, 1], ['b', 0.2, 1, 0]]);
    expect(renderReport(d)).toContain('nothing resolved');
  });

  it('nets equity round trips with fees, and keeps the broker account apart from the simulation', () => {
    const order = (signalRef: string, side: string, filledQty: number, filledAvgPrice: number, o = {}) => ({ signalRef, side, filledQty, filledAvgPrice, feeUsd: 1, mode: 'paper', ...o });
    const d = buildReportData(fakeConn({
      equitySignal: [{ ref: 'x', strategy: 'supply' }, { ref: 'y', strategy: 'supply' }, { ref: 'z', strategy: 'ipo' }],
      equityOrder: [
        order('x', 'BUY', 10, 100), order('x', 'SELL', 4, 110), order('x', 'SELL', 6, 105),
        // half sold: half the cost is realized, the rest is still open
        order('y', 'BUY', 10, 50), order('y', 'SELL', 5, 60),
        order('z', 'BUY', 1, 20, { mode: 'sim' }), order('q', 'BUY', 0, 0),
      ],
    }), NOW);
    expect(d.equityOrders!.rows).toEqual([
      expect.objectContaining({ mode: 'paper', strategy: 'supply', roundTrips: 1, wins: 1, realizedUsd: 440 + 630 - 2 - 1001 + (299 - 250.5), open: 1, openCostUsd: 250.5 }),
      expect.objectContaining({ mode: 'paper', strategy: 'unknown', roundTrips: 0, open: 0 }),
      expect.objectContaining({ mode: 'sim', strategy: 'ipo', roundTrips: 0, open: 1, openCostUsd: 21 }),
    ]);
  });

  it('puts failing feeds first', () => {
    const feed = (name: string, fails: number) => ({ feed: name, itemsDay: 3, medianLagSec: fails ? undefined : 240, consecutiveFailures: fails, lastOkAt: fails ? undefined : at(1), failingSince: fails ? at(2 * DAY) : undefined });
    const d = buildReportData(fakeConn({ feedHealth: [feed('good', 0), feed('dead', 9)] }), NOW);
    expect(d.feeds!.rows.map(f => f.feed)).toEqual(['dead', 'good']);
    expect(renderReport(d)).toContain('median lag 4 min');
    expect(renderDigest(d)).toContain('feed dead has failed for over a day');
  });
});

describe('estimates', () => {
  const day = (utcDay: number, conditionId: string, o = {}) => ({ policy: 'naive', utcDay, conditionId, rewardUsd: 10, fillPnlUsd: -6, markoutUsd: -99, inventoryMarkUsd: -1, minutesQuoted: 720, ...o });
  const tables = {
    shadowQuoteDay: [day(1, '0xa'), day(2, '0xa', { inventoryMarkUsd: -3 }), day(2, '0xb'), day(2, '0xa', { policy: 'skewed' })],
    opportunity: [
      { kind: 'reward', conditionId: '0xa', title: 'R', score: 116, capitalUsd: 480, ok: true, reasons: [] },
      { kind: 'carry', conditionId: '0xb', title: 'C', score: 0.2, capitalUsd: 0, ok: true, reasons: [] },
      { kind: 'carry', conditionId: '0xc', title: 'D', score: 0.3, capitalUsd: 0, ok: false, reasons: ['sports'] },
    ],
    backtestRun: [
      { id: 'old', strategy: 'carry', fromMs: 0n, toMs: BigInt(NOW), trades: 1, markets: 1, pnlUsd: 99, pnlLowUsd: undefined, pnlHighUsd: undefined, createdAt: at(100) },
      { id: 'new', strategy: 'carry', fromMs: 0n, toMs: BigInt(NOW), trades: 40, markets: 30, pnlUsd: 5, pnlLowUsd: -2, pnlHighUsd: 12, createdAt: at(1) },
    ],
  };

  it('nets the shadow book per policy, counting carried inventory once and markouts never', () => {
    const d = buildReportData(fakeConn(tables), NOW);
    expect(d.shadow!.rows[0]).toMatchObject({ policy: 'naive', netUsd: 30 - 18 + (-3 - 1), marketDays: 1.5, days: 2 });
    expect(d.shadow!.rows[1]).toMatchObject({ policy: 'skewed', netUsd: 3 });
  });

  it('shows the latest backtest with its interval, and says when there is none', () => {
    expect(renderReport(buildReportData(fakeConn(tables), NOW))).toMatch(/carry +PnL +\$5\.00 \(interval -\$2\.00 to \$12\.00\)/);
    expect(renderReport(buildReportData(fakeConn({ backtestRun: [tables.backtestRun[0]] }), NOW))).toContain('no interval computed');
  });

  it('counts every trial of a family and shows both verdicts', () => {
    const trial = (family: string, i: number, passedRaw: boolean, passedDeflated: boolean) => ({ family, variant: `v${i}`, effect: 1, pValue: 0.01, passedRaw, passedDeflated, createdAt: at(100 - i) });
    const text = renderReport(buildReportData(fakeConn({ strategyTrial: [trial('backtest:carry', 1, true, true), trial('backtest:carry', 2, false, false), trial('backtest:carry', 3, true, false)] }), NOW));
    expect(text).toMatch(/STRATEGY TRIALS .*\[estimate\]/);
    expect(text).toMatch(/backtest:carry +3 tried  passed alone 2, deflated 1  latest: alone pass, deflated fail \(p=0\.010\)  next must reach p ≤ 0\.0025/);
  });

  it('are labelled, and change no result', () => {
    const d = buildReportData(fakeConn({ ...tables, position: [position({ realizedPnlUsd: 5 })] }), NOW);
    for (const s of [d.rewards, d.carry, d.shadow!, d.backtests!]) expect(s.kind).toBe('estimate');
    expect(d.carry).toMatchObject({ listed: 2, rows: [{ conditionId: '0xb' }] });
    expect(d.positions).toEqual(buildReportData(fakeConn({ position: [position({ realizedPnlUsd: 5 })] }), NOW).positions);
    const text = renderDigest(d);
    expect(text.indexOf('Estimates, not results')).toBeGreaterThan(text.indexOf('All time: 1 closed, $5.00'));
    expect(text).not.toContain('116');
  });
});

describe('daily digest', () => {
  it('fits every channel however much there is to say', () => {
    const d = buildReportData(fakeConn({
      position: Array.from({ length: 80 }, (_, i) => position({ strategy: `strategy-with-a-long-name-${i}` })),
      session: Array.from({ length: 20 }, (_, i) => ({ id: BigInt(i), name: 'n'.repeat(200), mode: 'paper', status: 'killed', statusReason: 'r'.repeat(300), equityUsd: 1, bankrollUsd: 1, feesPaidUsd: 0 })),
    }), NOW);
    expect(renderDigest(d).length).toBeLessThanOrEqual(1900);
  });

  it('is due once per UTC day, from the chosen hour', () => {
    const midnight = Date.UTC(2026, 11, 21);
    expect(digestDay(midnight + 7 * 3_600_000 - 1, 7)).toBeUndefined();
    expect(digestDay(midnight + 7 * 3_600_000, 7)).toBe(midnight / 86_400_000);
    expect(digestDay(midnight + 86_400_000 - 1, 7)).toBe(midnight / 86_400_000);
    expect(digestDay(midnight, -1)).toBeUndefined();
    expect(digestDay(midnight, NaN)).toBeUndefined();
  });

  it('is sent once when several engines schedule it, and again the next day', async () => {
    const ledger = new Map<string, TaskInput>();
    // the reducer's rule: a key that exists is left alone
    const enqueueTasks = async ({ tasks }: { tasks: TaskInput[] }) => tasks.forEach(t => ledger.has(t.dedupeKey) || ledger.set(t.dedupeKey, t));
    const engine = (configured = true) => ({ conn: { ...fakeConn(), reducers: { enqueueTasks } }, hub: { watched: () => new Map() }, alerts: { configured: () => configured } }) as any;
    const digests = () => [...ledger.values()].filter(t => t.kind === 'digest');
    vi.setSystemTime(Date.UTC(2026, 11, 23, 9));
    await schedule(engine(false));
    expect(digests()).toHaveLength(0);
    const [a, b] = [engine(), engine()];
    await Promise.all([schedule(a), schedule(b)]);
    vi.setSystemTime(Date.UTC(2026, 11, 23, 20));
    await schedule(a);
    expect(digests()).toHaveLength(1);
    // a retry could send it twice
    expect(digests()[0].maxAttempts).toBe(1);
    vi.setSystemTime(Date.UTC(2026, 11, 24, 9));
    await schedule(b);
    expect(digests()).toHaveLength(2);
  });

  it('reaches a channel whatever alert kinds are chosen, and fails out loud when none accepts it', async () => {
    const hooks = config.connectors.webhooks;
    config.connectors.webhooks = ['https://hook.invalid/x'];
    try {
      const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
      const ctx = { conn: fakeConn(), alerts: new Alerts() } as any;
      expect((await digest(ctx, {} as any, {})).result).toEqual({ delivered: 1 });
      expect(JSON.parse(String(fetched.mock.calls[0][1]!.body))).toMatchObject({ kind: 'digest', text: expect.stringContaining('Daily report') });
      fetched.mockResolvedValue(new Response('no', { status: 500 }));
      await expect(digest(ctx, {} as any, {})).rejects.toThrow(/no channel/);
    } finally {
      config.connectors.webhooks = hooks;
    }
  });
});

describe('GET /api/report', () => {
  it('returns the object to a caller with the token and nothing to anyone else', async () => {
    const saved = { port: config.connectors.httpPort, token: config.connectors.controlToken };
    Object.assign(config.connectors, { httpPort: 0, controlToken: 'test-token' });
    const server = startHttp(() => ({ conn: fakeConn({ session: [{ id: 9_007_199_254_740_993n, name: 's', mode: 'paper', status: 'running', statusReason: '', equityUsd: 1, bankrollUsd: 1, feesPaidUsd: 0 }] }) }) as any, () => undefined) as http.Server;
    try {
      if (!server.listening) await new Promise(r => server.once('listening', r));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/report`;
      expect((await fetch(url)).status).toBe(401);
      const res = await fetch(url, { headers: { Authorization: 'Bearer test-token' } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ positions: { kind: 'result', rows: [] }, rewards: { kind: 'estimate' }, sessions: { rows: [{ id: '9007199254740993' }] } });
    } finally {
      server.close();
      Object.assign(config.connectors, { httpPort: saved.port, controlToken: saved.token });
    }
  });
});
