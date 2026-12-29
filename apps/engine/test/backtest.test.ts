import { describe, expect, it } from 'vitest';
import { DEFAULT_RISK, PriceTape, type PremiumMarket, type ResolvedMarket } from '@midas/core';
import type { Market, Signal } from '@midas/stdb-bindings/types';
import { measureCarry, measuredCarryEdge } from '../src/backtest/carry';
import { marketCategory, sampleEvents, toResolved, toUnsettled } from '../src/backtest/history';
import { parseArgs } from '../src/backtest/index';
import { measurePremium, premiumTable } from '../src/backtest/premium';
import { decideAsOf, replayCase, replayTable, summarize, type ReplayCase, type ReplayOutcome } from '../src/backtest/replay';
import { countRun, saveRun } from '../src/backtest/store';
import type { Conn } from '../src/stdb';
import { tsFromMs } from '../src/util/time';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 2, 12);

const raw = (o: Record<string, unknown> = {}) => ({
  conditionId: '0x1',
  question: 'Will it happen?',
  clobTokenIds: '["y","n"]',
  outcomes: '["Yes","No"]',
  outcomePrices: '["0","1"]',
  closed: true,
  umaResolutionStatus: 'resolved',
  startDate: '2026-01-01T00:00:00Z',
  endDate: '2026-02-01T00:00:00Z',
  closedTime: '2026-02-02 02:19:40+00',
  events: [{ id: '77' }],
  feesEnabled: true,
  feeSchedule: { rate: 0.01 },
  volumeNum: 1234,
  ...o,
});

describe('resolved markets from Gamma', () => {
  it('keeps what a replay needs', () => {
    const m = toResolved(raw({ tags: [{ label: 'Politics' }, { label: 'Middle East' }] }))!;
    expect(m).toMatchObject({ id: '0x1', event: '77', category: 'geopolitics', payoutYes: 0, feeRate: 0.01, sports: false, volumeUsd: 1234 });
    expect(m.closedMs).toBe(Date.UTC(2026, 1, 2, 2, 19, 40));
  });
  it('drops games, open markets and markets without a result', () => {
    expect(toResolved(raw({ sportsMarketType: 'moneyline' }))).toBeUndefined();
    expect(toResolved(raw({ gameStartTime: '2026-01-02 00:00:00+00' }))).toBeUndefined();
    expect(toResolved(raw({ closed: false }))).toBeUndefined();
    expect(toResolved(raw({ outcomePrices: '["0.5","0.5"]', umaResolutionStatus: null }))).toBeUndefined();
    // a voided market the oracle has finished pays half
    expect(toResolved(raw({ outcomePrices: '["0.5","0.5"]' }))!.payoutYes).toBe(0.5);
  });
  it('names a category from tags first, then from the fee schedule', () => {
    expect(marketCategory({ tags: [{ label: 'Trump' }, { label: 'Crypto' }] })).toBe('crypto');
    expect(marketCategory({ feeType: 'politics_elections_fees' })).toBe('politics');
    expect(marketCategory({ feeType: null })).toBe('other');
  });
  it('samples whole events, the same ones every time', () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ id: i, event: `e${i % 60}` }));
    const a = sampleEvents(rows, 50);
    expect(sampleEvents([...rows].reverse(), 50).map(r => r.event).sort()).toEqual(a.map(r => r.event).sort());
    for (const ev of new Set(a.map(r => r.event))) expect(a.filter(r => r.event === ev)).toHaveLength(5);
    expect(a).toHaveLength(50);
  });
});

describe('carry measurement', () => {
  const resolved = (i: number, won: boolean, category = 'politics'): ResolvedMarket => ({
    id: `m${i}`,
    event: `e${i}`,
    category,
    endMs: T0 + 30 * DAY,
    closedMs: T0 + 31 * DAY,
    payoutYes: won ? 1 : 0,
    feeRate: 0,
    sports: false,
    tape: new PriceTape([{ tMs: T0, p: 0.6 }, { tMs: T0 + DAY, p: 0.955 }, { tMs: T0 + 2 * DAY, p: 0.965 }]),
  });
  it('flags a category whose favourites lose more than their price says', () => {
    const sample = [...Array.from({ length: 200 }, (_, i) => resolved(i, i % 100 !== 0)), ...Array.from({ length: 200 }, (_, i) => resolved(1000 + i, i % 10 !== 0, 'culture'))];
    const d = measureCarry(sample, { halfSpread: 0.005 });
    expect(d.byCategory.politics.edge).toBeCloseTo(0.99 - 0.96, 9);
    expect(d.negativeCategories).toEqual(['culture']);
    expect(d.byBucket['95¢'].n).toBe(400);
    expect(d.byBucket['99¢'].n).toBe(0);
    expect(d.screen.asCharged.trades).toBe(400);
  });
  it('is read back by category, and says nothing when nothing was measured', () => {
    const detail = JSON.stringify(measureCarry(Array.from({ length: 50 }, (_, i) => resolved(i, true)), { halfSpread: 0.005 }));
    const conn = { db: { backtestRun: { iter: () => [{ strategy: 'carry', detail: '{}', createdAt: tsFromMs(T0) }, { strategy: 'carry', detail, createdAt: tsFromMs(T0 + DAY) }, { strategy: 'value', detail: '{}', createdAt: tsFromMs(T0 + 2 * DAY) }] } } } as unknown as Conn;
    expect(measuredCarryEdge(conn, 'politics')).toMatchObject({ n: 50, events: 50 });
    expect(measuredCarryEdge(conn, 'all')!.edge).toBeCloseTo(0.04, 9);
    expect(measuredCarryEdge(conn, 'weather')).toBeUndefined();
    expect(measuredCarryEdge({ db: { backtestRun: { iter: () => [] } } } as unknown as Conn, 'politics')).toBeUndefined();
  });
});

describe('long-dated premium measurement', () => {
  const FROM = Date.UTC(2024, 0, 1);
  /** `yes` of every ten markets resolve YES at a constant 40¢ */
  const sample = (yes: number, o: Partial<PremiumMarket> = {}): PremiumMarket[] =>
    Array.from({ length: 300 }, (_, i) => {
      const startMs = FROM + i * DAY;
      return {
        id: `m${i}`,
        event: `e${i}`,
        category: 'politics',
        startMs,
        endMs: startMs + 90 * DAY,
        closedMs: startMs + 80 * DAY,
        payoutYes: i % 10 < yes ? 1 : 0,
        feeRate: 0,
        sports: false,
        volumeUsd: 20_000,
        negRisk: false,
        yesNo: true,
        tape: new PriceTape([0.41, 0.42, 0.43, 0.41, 0.4, 0.4, 0.4].map((p, k) => ({ tMs: startMs + (k * DAY) / 2, p }))),
        ...o,
      };
    });
  const measure = (ms: PremiumMarket[], unsettled: PremiumMarket[] = []) => measurePremium(ms, { fromMs: FROM, toMs: FROM + 700 * DAY, unsettled, runs: 20 });

  it('finds a premium that is there and none that is not', () => {
    const rich = measure(sample(1));
    expect(rich.net1c.mean).toBeCloseTo(0.4 - 0.1 - 0.01, 9);
    expect(rich.verdict.replicated).toBe(true);
    const fair = measure(sample(4));
    expect(fair.net1c.mean).toBeCloseTo(-0.01, 9);
    expect(fair.verdict.text).toContain('did not replicate');
  });

  it('counts unsettled markets as lost in the worst case only', () => {
    const open = sample(10).slice(0, 100).map(m => ({ ...m, id: `u${m.id}`, event: `u${m.event}` }));
    const d = measure(sample(1), open);
    expect(d.net1c.n).toBe(300);
    expect(d.secondary['unsettled markets as lost']).toMatchObject({ n: 400 });
    expect(d.secondary['unsettled markets as lost'].mean).toBeLessThan(d.net1c.mean);
  });

  it('keeps the neg-risk control apart and splits it by what the group sums to', () => {
    // three 40¢ outcomes of one event sum to 1.2
    const group = sample(3, { negRisk: true }).slice(0, 3).map(m => ({ ...m, event: 'g' }));
    const d = measure([...sample(1), ...group, ...sample(3, { negRisk: true }).slice(10, 11)]);
    expect(d.net1c.n).toBe(300);
    expect(d.negRiskByMidSum['Σ mids > 1.05'].n).toBe(3);
    expect(d.negRiskByMidSum['Σ mids ≤ 1.05'].n).toBe(1);
    expect(premiumTable({ ...d, universe: { seen: 0, eligible: 0, noHistory: 0, failed: 0, replayed: 0, dropped: d.dropped } })).toContain('neg-risk 4');
  });

  it('reads an undecided market as a full loss, and a decided one not at all', () => {
    expect(toUnsettled(raw({ closed: false, outcomePrices: '["0.3","0.7"]' }), T0)).toMatchObject({ payoutYes: 1, closedMs: T0, yesNo: true, negRisk: false });
    expect(toUnsettled(raw(), T0)).toBeUndefined();
    expect(toResolved(raw({ outcomes: '["Up","Down"]' }))!.yesNo).toBe(false);
  });
});

describe('a stored run', () => {
  it('fits the reducer: a new id each time, whole milliseconds, no interval rather than a made-up one', async () => {
    const calls: any[] = [];
    const conn = { reducers: { recordBacktestRun: async (a: any) => void calls.push(a.run) } } as unknown as Conn;
    const run = { strategy: 'carry', params: { halfSpread: 0.005 }, fromMs: T0, toMs: T0 + DAY, trades: 0, markets: 0, events: 0, pnlUsd: 0, pnlLowUsd: NaN, pnlHighUsd: Infinity, detail: { n: 0 } };
    await saveRun(conn, run, new Date(T0));
    await saveRun(conn, run, new Date(T0 + 1));
    expect(new Set(calls.map(c => c.id)).size).toBe(2);
    expect(calls[0]).toMatchObject({ fromMs: BigInt(T0), toMs: BigInt(T0 + DAY), pnlLowUsd: undefined, pnlHighUsd: undefined });
    expect(JSON.parse(calls[0].detail)).toEqual({ n: 0 });
  });
});

describe('a run in the trial ledger', () => {
  /** A database that keeps what the reducer is given, and one old run stored before the ledger existed. */
  function ledger() {
    const rows: any[] = [];
    const runs = [{ strategy: 'carry', createdAt: tsFromMs(T0) }, { strategy: 'value', createdAt: tsFromMs(T0) }];
    const conn = {
      db: { strategyTrial: { iter: () => rows.values() }, backtestRun: { iter: () => runs.values() } },
      reducers: { recordStrategyTrials: async ({ trials }: any) => void rows.push(...trials.map((t: any) => ({ ...t, createdAt: tsFromMs(T0 + DAY + rows.length) }))) },
    } as unknown as Conn;
    return { conn, rows, runs };
  }
  // $3 a trade, interval from $0.40: passes when judged alone
  const run = { strategy: 'carry', params: { halfSpread: 0.005 }, fromMs: T0, toMs: T0 + DAY, trades: 100, markets: 90, events: 80, pnlUsd: 300, pnlLowUsd: 40, pnlHighUsd: 560, detail: {} };

  it('raises the bar with every run, a dry one and one from before the ledger included', async () => {
    const { conn, rows, runs } = ledger();
    const first = await countRun(conn, run, false, new Date(T0 + DAY));
    // the run stored on day 0 was the first try, so this is the second
    expect(first).toMatchObject({ passedRaw: true, passedDeflated: false, threshold: 0.05 / 6 });
    // a run stored after it was counted is not counted twice
    runs.push({ strategy: 'carry', createdAt: tsFromMs(T0 + 2 * DAY) });
    expect((await countRun(conn, run, true, new Date(T0 + 2 * DAY))).threshold).toBeCloseTo(0.05 / 12, 12);
    expect(rows[1]).toMatchObject({ family: 'backtest:carry', source: 'backtest', n: 100, clusters: 80, effect: 3, low: 0.4, high: 5.6, passedRaw: true, passedDeflated: false });
    // the same evidence as a first try would have been enough
    runs.length = 0;
    rows.length = 0;
    expect(await countRun(conn, run, false, new Date(T0 + DAY))).toMatchObject({ passedRaw: true, passedDeflated: true });
    await countRun(conn, run, true, new Date(T0 + 2 * DAY));
    expect(new Set(rows.map(r => r.id)).size).toBe(rows.length);
    expect(JSON.parse(rows[0].detail)).toMatchObject({ prior: 0, batch: 1, about: { stored: false } });
  });
  it('judges a run without an interval as failed, and an equity run by its excess return', async () => {
    const { conn, rows } = ledger();
    await countRun(conn, { ...run, trades: 0, pnlUsd: 0, pnlLowUsd: undefined, pnlHighUsd: undefined }, true, new Date(T0 + DAY));
    expect(rows[0]).toMatchObject({ effect: 0, pValue: 1, passedRaw: false, low: undefined });
    // made money, lost to the benchmark
    await countRun(conn, { ...run, claim: { effect: -0.01, low: -0.03, high: 0.01 } }, true, new Date(T0 + 2 * DAY));
    expect(rows[1]).toMatchObject({ effect: -0.01, passedRaw: false });
  });
});

describe('signal replay', () => {
  const signal = (o: Partial<Signal> = {}) =>
    ({ ref: 's1', newsId: 1n, conditionId: '0x1', createdAt: tsFromMs(T0 + 2 * MIN), layer: 'swarm', expectedDelta: 0.12, halfLifeMin: 20, probMarket: 0.5, probYes: 0.7, confidence: 0.6, disagreement: 0.1, ...o }) as unknown as Signal;
  const market = { conditionId: '0x1', eventId: 'ev', endDate: '2030-01-01T00:00:00Z', feeRate: 0, tickSize: 0.01 } as unknown as Market;
  const tape = (future: number[]) =>
    new PriceTape([...Array.from({ length: 120 }, (_, i) => ({ tMs: T0 - (119 - i) * MIN, p: 0.5 })), ...future.map((p, i) => ({ tMs: T0 + (3 + i) * MIN, p }))]);
  const kase = (future: number[], o: Partial<ReplayCase> = {}): ReplayCase => ({ signal: signal(), market, newsMs: T0, tape: tape(future), forecasts: [], ...o });

  it('decides the same whatever happens next', () => {
    const base = decideAsOf('reaction', kase([0.6, 0.62]), 0.005, DEFAULT_RISK);
    expect(base).toMatchObject({ outcome: 'YES', reasons: [] });
    for (const f of [[0.1, 0.1], [0.9, 0.95], []]) {
      const alt = kase(f, { settled: { tMs: T0 + DAY, payoutYes: 0 } });
      expect(decideAsOf('reaction', alt, 0.005, DEFAULT_RISK)).toEqual(base);
    }
  });
  it('books a target exit and a stop at the bid', () => {
    const won = replayCase('reaction', kase([0.55, 0.62]), 0.005);
    expect(won).toMatchObject({ kind: 'trade', trade: { outcome: 'YES', exit: { why: 'target' } } });
    if (won.kind === 'trade') expect(won.trade.pnlUsd).toBeCloseTo((100 / 0.505) * 0.615 - 100, 9);
    const lost = replayCase('reaction', kase([0.42]), 0.005);
    expect(lost).toMatchObject({ kind: 'trade', trade: { exit: { why: 'stop' } } });
    if (lost.kind === 'trade') expect(lost.trade.pnlUsd).toBeLessThan(0);
  });
  it('keeps the live gates: a move already made is not chased', () => {
    const chased = kase([0.6]);
    chased.tape = new PriceTape([...chased.tape.window(0, T0), { tMs: T0 + MIN, p: 0.58 }]);
    expect(replayCase('reaction', chased, 0.005)).toMatchObject({ kind: 'blocked' });
    const split = kase([0.6], { signal: signal({ probYes: 0.95, disagreement: 0 }), forecasts: [0.4, 0.45, 0.9] });
    const r = replayCase('value', split, 0.005);
    expect(r.kind === 'blocked' && r.reasons.join()).toMatch(/33% of forecasters agree/);
  });
  it('will not decide on a stale price', () => {
    const old = kase([]);
    old.tape = new PriceTape([{ tMs: T0 - DAY, p: 0.5 }]);
    expect(replayCase('reaction', old, 0.005)).toEqual({ kind: 'no-price' });
  });
  it('reports an empty record as empty', () => {
    const { run, detail } = summarize('reaction', [], 0.005, 0, 1);
    expect(run).toMatchObject({ trades: 0, markets: 0, pnlUsd: 0 });
    expect(detail.perTrade.n).toBe(0);
    expect(run.pnlLowUsd).toBeUndefined();
  });

  it('claims no edge from a few winning trades', () => {
    const win = (i: number): ReplayOutcome => ({
      kind: 'trade',
      trade: { signalRef: `s${i}`, market: `m${i}`, event: `e${i}`, outcome: 'YES', entryMs: T0 + (i % 6) * DAY, entry: 0.5, exit: { tMs: T0 + DAY, price: 0.6, why: 'target' }, pnlUsd: 5 + i / 10 },
    });
    const wins = (n: number) => summarize('reaction', Array.from({ length: n }, (_, i) => win(i)), 0.005, 0, 1);
    const few = wins(3);
    expect(few.run).toMatchObject({ trades: 3, pnlLowUsd: undefined, pnlHighUsd: undefined });
    expect(replayTable('reaction', few)).toContain('Too few events or days for an interval (3/20 events, 3/5 days)');
    const many = wins(20);
    expect(many.run.pnlLowUsd).toBeGreaterThan(0);
    expect(many.run.events).toBe(20);
    expect(replayTable('reaction', many)).toContain('The interval lies above zero.');
  });
});

describe('arguments', () => {
  it('accepts --a b and --a=b', () => {
    const { strategy, flags } = parseArgs(['carry', '--markets', '500', '--dry', '--from=2026-01-01']);
    expect(strategy).toBe('carry');
    expect(Object.fromEntries(flags)).toEqual({ markets: '500', dry: 'true', from: '2026-01-01' });
  });
});
