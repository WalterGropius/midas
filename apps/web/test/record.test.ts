// The Record page repeats the report's definitions because the browser cannot
// import the engine. These tests can: they run both on the same rows, so a
// change to one side alone fails here.
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_READINESS_RULES, evaluateReadiness, mulberry32, type ForecastObs, type TradeObs } from '@midas/core';
import { DEFAULT_FEED_IDS as ENGINE_DEFAULT_FEEDS, FEED_REGISTRY } from '../../engine/src/feeds/rss';
import { buildReportData } from '../../engine/src/report';
import { openByStrategy } from '../../engine/src/trade/decide';
import {
  bandRows,
  budgetRows,
  decisionSummary,
  equityRows,
  equitySignalLists,
  equityTripRows,
  eventIndex,
  gateRules,
  liveGate,
  opportunityRows,
  parseDetail,
  reasonKey,
  shadowRows,
  strategyRows,
} from '../src/features/record/data';
import { DEFAULT_FEED_IDS, FEED_GROUPS } from '../src/lib/feeds';

type Any = any;
const NOW = Date.UTC(2026, 11, 21, 12);
const at = (minAgo: number) => ({ microsSinceUnixEpoch: BigInt(NOW - minAgo * 60_000) * 1000n });

/** The engine reads its tables through a connection; this one holds plain arrays. */
function fakeConn(tables: Record<string, Any[]>): Any {
  const rows = (name: string) => tables[name] ?? [];
  const db = new Proxy({}, {
    get: (_t, name: string) => ({
      iter: () => rows(name).values(),
      key: { find: (k: string) => rows(name).find(r => r.key === k) },
      sessionId: { filter: (id: bigint) => rows(name).filter(r => r.sessionId === id) },
    }),
  });
  return { db };
}

const position = (o: Any = {}): Any => ({
  sessionId: 1n, conditionId: '0xa', eventId: '', outcome: 'YES', mode: 'paper', strategy: 'value', closed: true,
  shares: 0, markPrice: 0.5, costUsd: 0, realizedPnlUsd: 0, openedAt: at(9000), updatedAt: at(3000), ...o,
});
const sample = (component: string, refId: string, prob: number, outcome?: number, o: Any = {}): Any => ({ component, refId, prob, outcome, eventId: '', createdAt: at(3000), ...o });

/** A record with every shape in it: both modes, all strategies, open and closed, resolved and not. */
function bigRecord() {
  const rng = mulberry32(7);
  const calibrationSample: Any[] = [];
  const positions: Any[] = [];
  for (let i = 0; i < 400; i++) {
    const market = `0x${i % 90}`;
    const y = i % 90 < 45 ? 1 : 0;
    const ref = `sig${i}|${market}`;
    const outcome = i % 7 === 0 ? undefined : y;
    // half the rows carry their event, the rest are older and take it from the market
    const eventId = i % 2 ? `ev${(i % 90) >> 1}` : '';
    const stamp = { eventId, createdAt: at(1440 * (i % 12)) };
    calibrationSample.push(sample('fair:resolution', ref, 0.3 + 0.4 * rng(), outcome, stamp));
    if (i % 11) calibrationSample.push(sample('market:resolution', ref, 0.3 + 0.4 * rng(), outcome, stamp));
    calibrationSample.push(sample('reflex:news.relevance', ref, rng(), y));
    const closed = i % 3 !== 0;
    positions.push(position({
      conditionId: market, eventId, openedAt: at(1440 * (i % 9)), closed, mode: i % 13 === 0 ? 'live' : 'paper', strategy: ['reaction', 'value', 'arb', 'carry'][i % 4], sessionId: BigInt(1 + (i % 2)),
      shares: closed ? 0 : 100 * rng(), markPrice: rng(), costUsd: closed ? 0 : 50 * rng(), realizedPnlUsd: 4 * rng() - 1.8,
    }));
  }
  const market = Array.from({ length: 90 }, (_, i) => ({ conditionId: `0x${i}`, eventId: `ev${i >> 1}` }));
  return { calibrationSample, position: positions, market };
}

describe('the live gate', () => {
  it('reaches the engine’s verdict on the same rows', () => {
    const t = bigRecord();
    // the engine keeps its answer for five minutes, and the report below already asked for one
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86_400_000 });
    const engine = buildReportData(fakeConn(t), NOW).readiness;
    vi.useRealTimers();
    const gate = liveGate(t.calibrationSample, t.position, eventIndex(t.market));
    expect(gate.report).toEqual(engine);
    expect(gate.report).toMatchObject({ forecastEvents: 45, tradedEvents: 45 });
    // without the market table the older rows would stand alone
    expect(liveGate(t.calibrationSample, t.position).report.forecastEvents).toBeGreaterThan(45);
    expect(gate.report.resolved).toBeGreaterThan(50);
    expect(gate.report.tradedMarkets).toBeGreaterThan(20);
    expect(gate.unresolved).toBe(58);
  });

  it('shows a rule as not met exactly when the gate gives a reason', () => {
    const rng = mulberry32(3);
    let ready = 0;
    for (let round = 0; round < 60; round++) {
      const skill = rng();
      const drift = 2 * rng() - 0.6;
      const forecasts: ForecastObs[] = Array.from({ length: Math.floor(rng() * 1200) }, (_, i) => {
        const p = i % 2 ? 0.9 : 0.1;
        return { market: `m${i}`, day: i % 12, y: rng() < p ? 1 : 0, model: skill * p + (1 - skill) * 0.5, benchmark: 0.5 };
      });
      const trades: TradeObs[] = Array.from({ length: Math.floor(rng() * 120) }, (_, i) => ({ market: `m${i % 40}`, day: i % 12, pnlUsd: drift + rng() - 0.5, closed: rng() < 0.8 }));
      const r = evaluateReadiness(forecasts, trades, { ...DEFAULT_READINESS_RULES, bootstraps: 100 });
      const rules = gateRules(r);
      expect(rules.every(x => x.state === 'met')).toBe(r.ready);
      if (r.ready) ready++;
      if (r.resolved > 0 && r.tradedMarkets > 0) {
        // the core gives one reason for the two Brier rules, the page shows both
        const brierBoth = rules.find(x => x.id === 'brier')!.state === 'unmet' ? 1 : 0;
        expect(rules.filter(x => x.state === 'unmet')).toHaveLength(r.reasons.length + brierBoth);
      }
    }
    expect(ready).toBeGreaterThan(0);
  });

  it('calls an empty sample no data, not a pass', () => {
    const gate = liveGate([], []);
    expect(gate.report.ready).toBe(false);
    // the error of nothing is 0, which would satisfy the cap
    expect(gate.rules.filter(x => x.state === 'met')).toEqual([]);
    for (const id of ['calibration-bias', 'calibration-slope', 'calibration-error']) expect(gate.rules.find(x => x.id === id)).toMatchObject({ state: 'none', value: '—' });
    expect(JSON.stringify(gate.rules)).not.toMatch(/NaN|Infinity/);
  });

  it('counts an open loser against the closed winners', () => {
    const gate = liveGate([], [
      position({ realizedPnlUsd: 10 }),
      position({ conditionId: '0xb', closed: false, shares: 100, markPrice: 0.1, costUsd: 41 }),
      position({ conditionId: '0xc', strategy: 'arb', realizedPnlUsd: 500 }),
      position({ conditionId: '0xd', mode: 'live', realizedPnlUsd: 500 }),
    ]);
    expect(gate.closedPnlUsd).toBe(10);
    expect(gate.totalPnlUsd).toBe(-21);
    expect(gate.openPositions).toBe(1);
    // one closed market gives a "bound" of exactly its own profit
    expect(gate.rules.find(x => x.id === 'pnl')).toMatchObject({ state: 'met', provisional: true, note: expect.stringContaining('provisional: 1 of 20 markets') });
  });
});

describe('agreement with the results report', () => {
  const orders = [
    { ref: 's1:entry', signalRef: 's1', side: 'BUY', mode: 'paper', filledQty: 10, filledAvgPrice: 20, feeUsd: 1 },
    { ref: 's1:exit', signalRef: 's1', side: 'SELL', mode: 'paper', filledQty: 10, filledAvgPrice: 25, feeUsd: 1 },
    { ref: 's2:entry', signalRef: 's2', side: 'BUY', mode: 'paper', filledQty: 10, filledAvgPrice: 10, feeUsd: 0 },
    { ref: 's2:exit', signalRef: 's2', side: 'SELL', mode: 'paper', filledQty: 4, filledAvgPrice: 9, feeUsd: 0 },
    { ref: 's1b:entry', signalRef: 's1', side: 'BUY', mode: 'sim', filledQty: 5, filledAvgPrice: 20, feeUsd: 0 },
    { ref: 'x:entry', signalRef: 'x', side: 'BUY', mode: 'sim', filledQty: 0, filledAvgPrice: 0, feeUsd: 0 },
  ] as Any[];
  const signals = [
    { ref: 's1', strategy: 'supply', direction: 1, realizedReturn: 0.1, excessReturn: 0.04, createdAt: at(3) },
    { ref: 's2', strategy: 'supply', direction: 1, realizedReturn: -0.02, createdAt: at(2) },
    { ref: 's3', strategy: 'ipo', direction: 0, createdAt: at(1) },
    { ref: 's4', strategy: 'ipo', direction: 1, createdAt: at(0) },
  ] as Any[];
  const shadow = [
    { policy: 'tight', conditionId: '0xa', utcDay: 1, rewardUsd: 2, fillPnlUsd: -1, inventoryMarkUsd: -5, markoutUsd: -3, minutesQuoted: 60 },
    { policy: 'tight', conditionId: '0xa', utcDay: 2, rewardUsd: 1, fillPnlUsd: 0, inventoryMarkUsd: -2, markoutUsd: 0, minutesQuoted: 1440 },
    { policy: 'wide', conditionId: '0xa', utcDay: 2, rewardUsd: 0.5, fillPnlUsd: 0, inventoryMarkUsd: 0, markoutUsd: 0, minutesQuoted: 30 },
  ] as Any[];
  const band = (o: Any) => ({ model: 'timesfm', horizonMin: 60, conditionId: '0xa', q10: 0.4, q90: 0.6, realized: 0.5, ...o });
  const bands = [band({}), band({ realized: 0.7, conditionId: '0xb' }), band({ realized: undefined }), band({ horizonMin: 240 }), band({ model: 'naive', realized: undefined })] as Any[];
  const opps = [
    { key: 'r1', kind: 'reward', conditionId: '1', title: 'low', score: 1, capitalUsd: 10, ok: true, reasons: [], detail: '{"perDayLowUsd":0.5,"perDayHighUsd":"x"}' },
    { key: 'r2', kind: 'reward', conditionId: '2', title: 'high', score: 3, capitalUsd: 10, ok: false, reasons: ['thin'], detail: 'not json' },
    { key: 'c1', kind: 'carry', conditionId: '3', title: 'refused', score: 9, capitalUsd: 0, ok: false, reasons: ['disputed'], detail: '{}' },
    { key: 'c2', kind: 'carry', conditionId: '4', title: 'passes', score: 0.4, capitalUsd: 0, ok: true, reasons: [], detail: '{"price":0.97,"days":12}' },
  ] as Any[];
  const { position: positions } = bigRecord();
  const report = buildReportData(fakeConn({ position: positions, equityOrder: orders, equitySignal: signals, shadowQuoteDay: shadow, pathBand: bands, opportunity: opps }), NOW);

  it('strategies', () => {
    expect(strategyRows(positions).map(({ pnlLowPerMarket: _, ...r }) => r)).toEqual(report.positions.rows.map(({ closedDay: _c, realizedDayUsd: _r, ...r }) => r));
  });
  it('shadow book, bands and equities', () => {
    expect(shadowRows(shadow)).toEqual(report.shadow!.rows);
    expect(shadowRows(shadow)[0].netUsd).toBe(0);
    expect(bandRows(bands)).toEqual(report.bands!.rows);
    expect(equityRows(signals)).toEqual(report.equities.rows);
    expect(equityTripRows(orders, signals)).toEqual(report.equityOrders!.rows);
  });
  it('opportunities, with the numbers behind them when the JSON is readable', () => {
    const { rewards, carry } = opportunityRows(opps);
    expect(rewards.map(r => [r.title, r.usdPerDay])).toEqual(report.rewards.rows.map(r => [r.title, r.usdPerDay]));
    expect(rewards.map(r => [r.lowUsd, r.highUsd])).toEqual([[undefined, undefined], [0.5, undefined]]);
    expect(carry.filter(c => c.ok).map(c => c.title)).toEqual(report.carry.rows.map(c => c.title));
    // what passes comes before a higher yield that was refused
    expect(carry.map(c => c.title)).toEqual(['passes', 'refused']);
  });
  it('equity signals split by what is known about them', () => {
    const l = equitySignalLists(signals);
    expect([l.open, l.blocked, l.scored].map(xs => xs.map(s => s.ref))).toEqual([['s4'], ['s3'], ['s2', 's1']]);
  });
  it('feed ids', () => {
    expect(FEED_GROUPS.flatMap(g => g.ids).sort()).toEqual(Object.keys(FEED_REGISTRY).sort());
    expect(DEFAULT_FEED_IDS).toEqual(ENGINE_DEFAULT_FEEDS);
  });
});

describe('strategy record', () => {
  it('gives an interval only for as many markets, events and days as the gate asks for', () => {
    const rows = (n: number, o: Any = {}) => strategyRows(Array.from({ length: n }, (_, i) => position({ conditionId: `m${i}`, openedAt: at(1440 * (i % 5)), realizedPnlUsd: 1 + (i % 2), ...o })));
    expect(rows(19)[0].pnlLowPerMarket).toBeUndefined();
    expect(rows(20)[0].pnlLowPerMarket).toBeGreaterThan(1);
    expect(rows(20, { eventId: 'one' })[0].pnlLowPerMarket).toBeUndefined();
    expect(rows(20, { openedAt: at(0) })[0].pnlLowPerMarket).toBeUndefined();
  });
});

describe('capital budgets', () => {
  const session = (o: Any = {}): Any => ({ id: 1n, name: 's', mode: 'paper', status: 'running', equityUsd: 1000, strategyCaps: [{ strategy: 'value', maxPct: 0.2 }, { strategy: 'arb', maxPct: 0.1 }], ...o });
  const positions = [
    // marked below cost: the cost counts
    position({ closed: false, shares: 100, markPrice: 0.5, costUsd: 80, realizedPnlUsd: 3 }),
    position({ closed: false, conditionId: '0xb', strategy: 'reaction', shares: 100, markPrice: 0.9, costUsd: 50 }),
    position({ realizedPnlUsd: -4 }),
  ];
  const orders = [
    { sessionId: 1n, status: 'open', side: 'BUY', size: 300, filledSize: 100, price: 0.6, strategy: 'value' },
    { sessionId: 1n, status: 'filled', side: 'BUY', size: 300, filledSize: 300, price: 0.6, strategy: 'value' },
    { sessionId: 1n, status: 'open', side: 'SELL', size: 300, filledSize: 0, price: 0.6, strategy: 'value' },
  ] as Any[];

  it('counts capital at work the way the engine sizes against it', () => {
    const rows = budgetRows([session()], positions, orders);
    const engine = openByStrategy({ conn: fakeConn({ position: positions, tradeOrder: orders }) } as Any, 1n);
    for (const r of rows) expect(r.committedUsd).toBeCloseTo(engine[r.strategy] ?? 0, 9);
    expect(rows.map(r => r.strategy)).toEqual(['arb', 'reaction', 'value']);
    expect(rows[0]).toMatchObject({ committedUsd: 0, capUsd: 100, roomUsd: 100 });
    expect(rows[1]).toMatchObject({ committedUsd: 90, capPct: undefined, roomUsd: undefined });
    // 80 at cost + 200 resting × 0.60 = exactly the cap
    expect(rows[2]).toMatchObject({ committedUsd: 200, capUsd: 200, roomUsd: 0, realizedUsd: -1, unrealizedUsd: -30 });
  });

  it('leaves archived sessions out', () => {
    expect(budgetRows([session({ status: 'archived' })], positions, orders)).toEqual([]);
  });
});

describe('decisions', () => {
  it('counts one gate as one reason whatever its numbers', () => {
    expect(reasonKey('gap 1.2 < hurdle 3.4 pts')).toBe(reasonKey('gap -0.8 < hurdle 12.0 pts'));
    const d = decisionSummary([
      { strategy: 'value', verdict: 'rejected', reasons: ['gap 1.2 < hurdle 3.4 pts', 'gap 1.3 < hurdle 3.4 pts', 'other'] },
      { strategy: 'value', verdict: 'rejected', reasons: ['gap 2.2 < hurdle 9.4 pts'] },
      { strategy: 'reaction', verdict: 'approved', reasons: ['note'] },
    ] as Any[]);
    expect(d.byStrategy).toEqual([{ strategy: 'reaction', approved: 1, rejected: 0 }, { strategy: 'value', approved: 0, rejected: 2 }]);
    expect(d.reasons).toEqual([{ reason: 'gap # < hurdle # pts', decisions: 2 }, { reason: 'other', decisions: 1 }]);
    expect(d.rejected).toBe(2);
  });
});

it('survives a broken detail column', () => {
  for (const x of ['', 'null', '[1]', '{']) expect(parseDetail(x)).toEqual({});
});
