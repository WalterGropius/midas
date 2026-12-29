// The Record page repeats the report's definitions because the browser cannot
// import the engine. These tests can: they run both on the same rows, so a
// change to one side alone fails here.
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { decisionFunnel, DEFAULT_READINESS_RULES, evaluateReadiness, exitRows, mulberry32, nextCatalystMs, reflexRecord, swarmCost, type ForecastObs, type TradeObs } from '@midas/core';
import { DEFAULT_FEED_IDS as ENGINE_DEFAULT_FEEDS, FEED_REGISTRY } from '../../engine/src/feeds/rss';
import { buildReportData } from '../../engine/src/report';
import { EXTRA_SECTIONS } from '../../engine/src/report/extra';
import { openByStrategy } from '../../engine/src/trade/decide';
import {
  bandRows,
  budgetRows,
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
import {
  adaptiveBand,
  barWindows,
  carryShadow,
  confirmRows,
  executionTable,
  gateRows,
  heldBidShadow,
  optionsShadow,
  poolingRows,
  premiumShadow,
  refusalReasons,
  restingRows,
  searchSourceRows,
  SECTION_KIND,
  trialRows,
  violationShadow,
} from '../src/features/record/sections';
import { upcomingCatalysts } from '../src/lib/catalysts';
import { decisionList, reasonLines } from '../src/lib/decisions';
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
      conditionId: { find: (k: string) => rows(name).find(r => r.conditionId === k) },
      sessionId: { filter: (id: bigint) => rows(name).filter(r => r.sessionId === id) },
    }),
  });
  return { db };
}

let day = 0;
/** The engine keeps its readiness for five minutes whatever the rows, so every call gets a later day. */
function freshReport(tables: Record<string, Any[]>) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86_400_000 * ++day });
  const report = buildReportData(fakeConn(tables), NOW);
  vi.useRealTimers();
  return report;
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
    const engine = freshReport(t).readiness;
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
    const old = { status: '', codes: [], attempt: 0, verdict: 'rejected' };
    const d = refusalReasons([
      { ref: 'a', ...old, reasons: ['gap 1.2 < hurdle 3.4 pts', 'gap 1.3 < hurdle 3.4 pts', 'other'] },
      { ref: 'b', ...old, reasons: ['gap 2.2 < hurdle 9.4 pts'] },
      { ref: 'c', ...old, verdict: 'approved', reasons: ['note'] },
      { ref: 'd', ...old, status: 'wait', codes: ['spread_wide', 'below_hurdle'], reasons: ['spread 5 pts', 'edge 1 pt', 'a note'] },
      { ref: 'd:w1', ...old, attempt: 1, status: 'skip', codes: ['below_hurdle'], reasons: ['edge 1 pt'] },
    ] as Any[]);
    expect(d.rows).toEqual([
      { reason: 'gap # < hurdle # pts', coded: false, cases: 2 },
      { reason: 'below_hurdle', coded: true, cases: 1 },
      { reason: 'other', coded: false, cases: 1 },
    ]);
    expect(d.refused).toBe(3);
  });

  it('lists a chain of looks once, under what came of it', () => {
    const row = (ref: string, attempt: number, status: string, minAgo: number, verdict = 'rejected') => ({ ref, attempt, status, verdict, createdAt: at(minAgo) });
    const list = decisionList([
      row('dec:s1:1:w2', 2, 'approved', 5, 'approved'),
      row('dec:s1:1', 0, 'wait', 30),
      row('dec:s2:1', 0, 'skip', 10),
      row('dec:s1:1:w1', 1, 'blocked', 20),
      row('dec:old:1', 0, '', 900),
      row('dec:older:1', 0, '', 901, 'approved'),
    ] as Any[]);
    expect(list.map(c => [c.attempts[0].ref, c.state, c.attempts.map(a => a.status)])).toEqual([
      ['dec:s1:1', 'approved', ['wait', 'blocked', 'approved']],
      ['dec:s2:1', 'skip', ['skip']],
      ['dec:old:1', 'rejected', ['']],
      ['dec:older:1', 'approved', ['']],
    ]);
  });

  it('gives a note no code', () => {
    expect(reasonLines({ codes: ['spread_wide'], reasons: ['spread 5 pts', 'stake cut'] })).toEqual([{ code: 'spread_wide', text: 'spread 5 pts' }, { code: undefined, text: 'stake cut' }]);
  });
});

/** Rows for every section whose definition the page shares with the report. */
function sharedRecord() {
  const rng = mulberry32(5);
  const t: Record<string, Any[]> = { decision: [], decisionScore: [], market: [], tradeOrder: [], position: [], venueFill: [], priceBar: [], calibrationSample: [], signal: [], agentForecast: [], llmUsage: [], confirmWeight: [], fittedParam: [], shadowCandidate: [], shadowQuote: [], shadowQuoteDay: [], pathBand: [], bandScale: [], strategyTrial: [], reconcileDay: [] };
  for (let i = 0; i < 160; i++) {
    const conditionId = `0x${i}`;
    const eventId = `e${Math.floor(i / 2)}`;
    t.market.push({ conditionId, eventId });
    const code = ['below_hurdle', 'spread_wide', 'halt'][i % 3];
    t.decision.push({ ref: `dec:${i}:1`, conditionId, strategy: i % 2 ? 'value' : 'reaction', verdict: 'rejected', status: i % 9 ? 'wait' : '', codes: i % 9 ? [code] : [], reasons: [], attempt: 0, createdAt: at(5000 - i) });
    if (i % 5 === 0) t.decision.push({ ...t.decision.at(-1), ref: `dec:${i}:1:w1`, attempt: 1, verdict: 'approved', status: 'approved', codes: [] });
    t.decisionScore.push({ decisionRef: t.decision.at(-1).ref, returnPerUsd: rng() - 0.4 });

    const price = 0.3 + 0.4 * rng();
    const order = { sessionId: 1n, conditionId, outcome: i % 4 ? 'YES' : 'NO', mode: i % 7 ? 'paper' : 'live', status: 'filled', strategy: 'value', stopPrice: price - 0.05, exitReason: '', feeUsd: 0.1, filledSize: 10 };
    // every third entry rested a cent under the offer
    const opened = 3000 - i;
    t.tradeOrder.push({ ...order, ref: `b${i}`, side: 'BUY', price, avgFillPrice: price, refPrice: i % 3 ? price - 0.01 : price + 0.01, createdAt: at(opened + 9), updatedAt: at(opened) });
    if (i % 2) t.tradeOrder.push({ ...order, ref: `s${i}`, side: 'SELL', price, avgFillPrice: price - 0.06, refPrice: price, exitReason: 'stop', createdAt: at(opened - 200), updatedAt: at(opened - 200) });
    t.position.push(position({ conditionId, eventId, outcome: order.outcome, mode: order.mode, strategy: i % 4 ? 'value' : 'reaction', origin: i % 4 ? 'signal' : 'reflex', closed: i % 2 === 1, shares: i % 2 ? 0 : 10, costUsd: i % 2 ? 0 : 5, realizedPnlUsd: i % 2 ? rng() - 0.5 : 0, openedAt: at(opened), updatedAt: at(opened - 200) }));
    for (const m of [-300, 0, 1, 2, 3, 4, 30, 55, 57, 59, 90]) t.priceBar.push({ conditionId, ts: at(opened - m), close: price + 0.05 * (rng() - 0.5) });
    if (i % 7 === 0) t.venueFill.push({ orderRef: `b${i}`, shares: 10, price, bookedAt: at(opened + 4) });

    const y = rng() < 0.5 ? 1 : 0;
    const sample = (component: string, ref: string, prob: number) => t.calibrationSample.push({ component, refId: `${ref}|${conditionId}`, prob, outcome: y, eventId, createdAt: at(9000 - i), resolvedAt: at(1000), state: '{"liquidityUsd":50000,"hoursLeft":200,"weights":{}}' });
    const signal = { newsId: 0n, conditionId, createdAt: at(9000 - i), probMarket: 0.5, costUsd: 0.01, evidenceSource: '' };
    t.signal.push({ ...signal, id: BigInt(i + 1), ref: `w${i}`, layer: 'swarm' });
    t.signal.push({ ...signal, id: BigInt(1000 + i), ref: `p${i}`, layer: 'pro', evidenceSource: i % 2 ? 'perplexity' : 'gemini-grounding' });
    for (const c of ['consensus:resolution', 'fair:resolution', 'market:resolution']) sample(c, `w${i}`, 0.2 + 0.6 * rng());
    sample('pro:resolution', `p${i}`, 0.2 + 0.6 * rng());
    for (const model of ['gemini-3.8-flash', 'gemini-3.8-flash', 'openai/gpt-6.1-terra']) t.agentForecast.push({ signalId: BigInt(i + 1), agentId: 1n, model, probYes: 0.1 + 0.8 * rng() });
  }
  t.llmUsage.push({ key: 'u', route: 'swarm', model: 'gemini-3.8-flash', hour: at(20_000), costUsd: 3 });
  t.confirmWeight.push(
    { name: 'pro supervisor', observations: 90, markets: 80, hitRate: 0.7, low: 0.59, high: 0.79, inUse: true, pairs: '{"swarm agreement":0.8}' },
    { name: 'swarm agreement', observations: 9, markets: 8, hitRate: 0.6, low: 0.3, high: 0.8, inUse: false, pairs: 'broken' },
    { name: 'price momentum', observations: 0, markets: 0, hitRate: 0, low: 0, high: 0, inUse: false, pairs: '{}' }
  );
  const DAY = 1440;
  const day = Math.floor(NOW / 86_400_000);
  for (let i = 0; i < 90; i++) {
    const conditionId = `0x${i}`;
    const found = { conditionId, eventId: i % 5 ? `e${i >> 1}` : '', midPrice: 0.6, feePerShare: 0.01, foundAt: at((130 - i) * DAY), lastSeenAt: at((130 - i) * DAY - 10 * (i % 3)), seenCount: 1 + (i % 3), edgeUsd: rng() * 9 };
    const ruled = i % 3 ? { status: 'scored', payout: i % 4 ? 1 : 0, scoredAt: at((60 - (i % 50)) * DAY), disputed: i % 11 === 0 } : { status: 'open' };
    t.shadowCandidate.push(
      { ...found, ...ruled, kind: 'premium', grp: i % 2 ? 'new' : 'backlog', entryPrice: 0.61, detail: i === 7 ? 'broken' : JSON.stringify({ endMs: NOW + (i - 60) * DAY * 60_000 }) },
      { ...found, ...ruled, kind: 'carry', grp: ['verified', 'not-verified', 'unsure'][i % 3], entryPrice: 0.97, detail: '{"prob":0.02}' },
      { ...found, status: 'ended', kind: 'violation', grp: i % 2 ? 'ladder' : 'yes-basket', entryPrice: 0.9, detail: '{}' }
    );
    for (const policy of ['premium-no', 'tight']) {
      const filledShares = i % 2 ? 40 : 0;
      t.shadowQuote.push({ policy, conditionId, eventId: found.eventId, price: 0.6, filledShares, placedAt: at((100 - i) * DAY), markoutOneMin: filledShares ? rng() - 0.5 : undefined, markoutThirtyMin: filledShares ? rng() - 0.5 : undefined, settledPnlUsd: i % 3 ? 16 : undefined });
      // 0x900+ has neither a market row nor a quote with an event
      t.shadowQuoteDay.push({ policy, conditionId: i % 9 ? conditionId : `0x9${i}`, utcDay: day - (i % 30), rewardUsd: 3 * rng(), fillPnlUsd: -rng(), inventoryMarkUsd: 0, markoutUsd: 0, minutesQuoted: 6000 });
    }
    for (const [model, w] of [['logit-random-walk', 0.08], ['walk-adaptive', 0.05]] as const) {
      const realized = i % 8 ? 0.5 + 0.1 * (((i * 37) % 21) / 10 - 1) : undefined;
      t.pathBand.push({ model, horizonMin: i % 2 ? 30 : 120, conditionId, madeAtMin: 1000 * i, priceAtMade: 0.5, q10: 0.5 - w, q50: 0.5, q90: 0.5 + w, realized });
    }
    const passedRaw = i % 4 === 0;
    t.strategyTrial.push({ family: i % 3 ? 'fit:pool' : 'carry', variant: `v${i}`, effect: rng(), pValue: i % 5 ? rng() : undefined, passedRaw, passedDeflated: i % 8 === 0, createdAt: at(i) });
  }
  t.bandScale.push({ model: 'walk-adaptive', horizonMin: 120, scale: 0.6, n: 40 }, { model: 'walk-adaptive', horizonMin: 30, scale: 0.5, n: 41 }, { model: 'other', horizonMin: 30, scale: 9, n: 1 });
  // one booked fill on a day that claims three
  t.venueFill.push({ orderRef: 'none', sessionId: 1n, shares: 1, price: 0.5, bookedAt: at(DAY) });
  t.reconcileDay.push({ key: `${day - 1}:1`, sessionId: 1n, utcDay: day - 1, checks: 9, mismatches: 0, venueFills: 3 }, { key: `${day - 3}:2`, sessionId: 2n, utcDay: day - 3, checks: 9, mismatches: 1, venueFills: 0 });
  const optionEvent = (asset: string, inDays: number) => ({ asset, expiryMs: NOW + inDays * DAY * 60_000, firstMadeMin: NOW / 60_000 - 5 * DAY, n: 9, markets: 3, lossOptions: rng(), lossMarket: rng(), coveredOptions: 7, coveredMarket: 8, nWalk: 5, lossWalk: rng(), lossOptionsOnWalk: rng(), absGap: 0.1, closed: 0.02, gapSquared: 0.05 });
  for (const [i, value] of [optionEvent('BTC', -1), optionEvent('ETH', -2), optionEvent('BTC', 2), null].entries()) t.fittedParam.push({ key: `options-implied:${i}`, kind: 'options-implied', value: JSON.stringify(value) });
  t.fittedParam.push({ key: 'violations:window', kind: 'scan-window', value: JSON.stringify({ startMs: NOW - 3 * DAY * 60_000, scans: 800, days: 7 }) });
  t.fittedParam.push({ key: 'pool:x', value: '{}' }, { key: 'evidence:source:one', value: JSON.stringify({ sources: ['gemini-grounding', 'perplexity'], fromMs: 0, toMs: NOW }) });
  return t;
}

describe('sections shared with the report', () => {
  const t = sharedRecord() as Record<string, Any[]>;
  const { extra } = freshReport(t);
  const eventOf = eventIndex(t.market);
  // the page asks for these minute prices and no others
  const windows = barWindows(t.tradeOrder);
  const ms = (x: Any) => Number(x.microsSinceUnixEpoch / 1000n);
  const bars = t.priceBar.filter(b => windows.some(w => w.conditionId === b.conditionId && ms(b.ts) >= w.fromMs && ms(b.ts) <= w.toMs));
  const page: Record<keyof typeof SECTION_KIND, unknown[]> = {
    funnel: decisionFunnel(t.decision),
    gates: gateRows(t.decision, t.decisionScore, t.market),
    confirmations: confirmRows(t.confirmWeight),
    reflexTrades: [reflexRecord(t.position)],
    execution: executionTable({ orders: t.tradeOrder, positions: t.position, venueFills: t.venueFill, bars, nowMs: NOW }),
    exits: exitRows(t.tradeOrder, t.position),
    pooling: poolingRows(t.calibrationSample, t.signal, t.agentForecast),
    swarmCost: swarmCost({ usage: t.llmUsage, signals: t.signal, forecasts: t.agentForecast }),
    evidence: searchSourceRows(t.signal, t.calibrationSample, t.fittedParam, NOW).rows,
    trials: trialRows(t.strategyTrial),
    resting: restingRows({ readiness: liveGate(t.calibrationSample, t.position, eventOf).report, days: t.reconcileDay, venueFills: t.venueFill, shadowDays: t.shadowQuoteDay, shadowQuotes: t.shadowQuote, eventOf, nowMs: NOW }),
    adaptiveBand: [adaptiveBand(t.pathBand, t.bandScale, eventOf)],
    carryVerified: [carryShadow(t.shadowCandidate, NOW)],
    violations: [violationShadow(t.shadowCandidate, t.fittedParam)],
    optionsImplied: [optionsShadow(t.fittedParam, NOW)],
    premium: premiumShadow(t.shadowCandidate, NOW),
    'held-bid': heldBidShadow(t.shadowQuote, t.shadowCandidate, NOW),
  };

  /** Sections a person can read in the report only. Say why when adding one. */
  const REPORT_ONLY: string[] = [];

  it('has a card for every section of the report', () => {
    const ids = EXTRA_SECTIONS.map(x => x.id).filter(id => !REPORT_ONLY.includes(id));
    expect(Object.keys(SECTION_KIND).sort()).toEqual([...ids].sort());
    const dir = new URL('../src/features/record/', import.meta.url);
    const cards = fs.readdirSync(dir).filter(f => f.endsWith('.tsx')).map(f => fs.readFileSync(new URL(f, dir), 'utf8')).join('\n');
    expect(ids.filter(id => !cards.includes(`kind={SECTION_KIND.${id}}`) && !cards.includes(`kind={SECTION_KIND['${id}']}`))).toEqual([]);
  });

  it.each(Object.keys(page) as (keyof typeof page)[])('%s: the same rows under the same label', id => {
    expect(page[id].length).toBeGreaterThan(0);
    expect(page[id]).toEqual(extra[id].rows);
    expect(SECTION_KIND[id]).toBe(extra[id].kind);
  });

  it('counts only venue fills that were booked, from the last mismatch on', () => {
    expect((page.resting as Any[]).find(r => r.id === 'reconcile')).toMatchObject({ met: false, state: expect.stringContaining('1/14 clean days, 1/60 venue fills') });
  });

  it('shows no shadow test before its first row', () => {
    expect([carryShadow([], NOW), violationShadow([], []), optionsShadow([], NOW), adaptiveBand([], [], eventOf)]).toEqual([undefined, undefined, undefined, undefined]);
    expect([premiumShadow([], NOW), heldBidShadow([], [], NOW)]).toEqual([[], []]);
  });

  it('judges resting fills on a fraction of the minute prices', () => {
    expect(bars.length).toBeLessThan(t.priceBar.length / 2);
    const rows = page.execution as Any[];
    expect(rows.every(r => r.makerFills > 0 && r.markoutShort.n === r.makerFills && r.markoutLong.n === r.makerFills)).toBe(true);
  });
});

describe('scheduled events', () => {
  it('lists what is ahead for these markets, by the rule the gate uses', () => {
    const markets = [{ conditionId: '0xfed', eventId: 'a', question: 'Will the Fed cut rates in January?' }, { conditionId: '0xcup', eventId: 'b', question: 'Will the home team win?' }] as Any[];
    const event = (key: string, minAhead: number, o: Any) => ({ key, title: '', kind: 'sports', eventId: '', conditionIds: [], startsAt: at(-minAhead), ...o });
    const events = [
      event('fomc', 900, { kind: 'macro', title: 'FOMC rate decision' }),
      event('cup', 60, { conditionIds: ['0xcup'] }),
      event('over', -5, { conditionIds: ['0xcup'] }),
      event('elsewhere', 30, { conditionIds: ['0xother'] }),
    ] as Any[];
    const list = upcomingCatalysts(events, markets, NOW);
    expect(list.map(u => [u.catalyst.key, u.conditionIds])).toEqual([['cup', ['0xcup']], ['fomc', ['0xfed']]]);
    for (const m of markets) {
      expect(list.find(u => u.conditionIds.includes(m.conditionId))!.startMs).toBe(nextCatalystMs(events.map(e => ({ ...e, startMs: ms(e.startsAt) })), m, NOW));
    }
  });
  const ms = (x: Any) => Number(x.microsSinceUnixEpoch / 1000n);
});

it('survives a broken detail column', () => {
  for (const x of ['', 'null', '[1]', '{']) expect(parseDetail(x)).toEqual({});
});
