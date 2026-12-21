import { describe, expect, it } from 'vitest';
import {
  carryReturn,
  clusterBootstrap,
  compareEdge,
  edgeRow,
  firstInBand,
  firstScreened,
  firstTouches,
  onePerEvent,
  preNewsMedian,
  PriceTape,
  replayExit,
  wilson,
  type CarryEntry,
  type ResolvedMarket,
} from '../src/backtest';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const daily = (ps: number[]) => new PriceTape(ps.map((p, i) => ({ tMs: T0 + i * DAY, p })));

const market = (ps: number[], o: Partial<ResolvedMarket> = {}): ResolvedMarket => ({
  id: 'm',
  event: 'e',
  category: 'politics',
  endMs: T0 + 40 * DAY,
  closedMs: T0 + 40 * DAY,
  payoutYes: 1,
  feeRate: 0,
  sports: false,
  tape: daily(ps),
  ...o,
});

const A = { halfSpread: 0.005 };

describe('PriceTape', () => {
  it('answers with the last price known, never a later one', () => {
    const t = daily([0.1, 0.2, 0.3]);
    expect(t.at(T0 - 1)).toBeUndefined();
    expect(t.at(T0 + DAY - 1)).toBe(0.1);
    expect(t.at(T0 + DAY)).toBe(0.2);
    expect(t.at(T0 + 10 * DAY, DAY)).toBeUndefined();
    expect(t.window(T0, T0 + DAY).map(x => x.p)).toEqual([0.1, 0.2]);
    expect(t.after(T0 + DAY).map(x => x.p)).toEqual([0.3]);
  });
  it('sorts its input and drops what is not a price', () => {
    const t = new PriceTape([{ tMs: 2, p: 0.2 }, { tMs: 1, p: 0.1 }, { tMs: 3, p: NaN }, { tMs: 4, p: 1.2 }]);
    expect(t.size).toBe(2);
    expect(t.at(5)).toBe(0.2);
  });
  it('takes the pre-news median from the hour that ended ten minutes before', () => {
    const news = T0 + DAY;
    const t = new PriceTape([
      { tMs: news - 50 * 60_000, p: 0.4 },
      { tMs: news - 40 * 60_000, p: 0.42 },
      { tMs: news - 30 * 60_000, p: 0.41 },
      { tMs: news - 5 * 60_000, p: 0.7 },
    ]);
    expect(preNewsMedian(t, news)).toBe(0.41);
    expect(preNewsMedian(t, news - 45 * 60_000)).toBeUndefined();
  });
});

describe('intervals', () => {
  it('treats copies of one event as one observation', () => {
    const base = Array.from({ length: 40 }, (_, i) => ({ cluster: `e${i}`, value: i % 4 === 0 ? -1 : 1 }));
    const copied = base.flatMap(r => Array.from({ length: 25 }, () => r));
    const a = clusterBootstrap(base);
    const b = clusterBootstrap(copied);
    expect(b.mean).toBeCloseTo(a.mean, 12);
    expect(b.n).toBe(1000);
    expect(b.clusters).toBe(40);
    // 25× the rows, the same width
    expect(b.high - b.low).toBeCloseTo(a.high - a.low, 12);
  });
  it('is empty without data and ignores values that are not numbers', () => {
    expect(clusterBootstrap([])).toEqual({ mean: 0, low: 0, high: 0, n: 0, clusters: 0 });
    expect(clusterBootstrap([{ cluster: 'a', value: NaN }, { cluster: 'b', value: 2 }]).n).toBe(1);
  });
  it('wilson keeps doubt when every trial won', () => {
    expect(wilson(1, 30).low).toBeCloseTo(0.8865, 3);
    expect(wilson(1, 3000).low).toBeGreaterThan(0.998);
    expect(wilson(0.5, 0)).toEqual({ low: 0, high: 1 });
  });
});

describe('carry entries', () => {
  it('records the first touch of each bucket, on whichever side is the favourite', () => {
    const t = firstTouches(market([0.5, 0.955, 0.965, 0.952, 0.985]), A);
    expect([...t.keys()]).toEqual([0.95, 0.96, 0.98]);
    expect(t.get(0.95)!.tMs).toBe(T0 + DAY);
    expect(t.get(0.95)!.ask).toBeCloseTo(0.96, 12);
    const no = firstTouches(market([0.5, 0.045], { payoutYes: 0 }), A).get(0.95)!;
    expect(no.outcome).toBe('NO');
    expect(no.payout).toBe(1);
  });
  it('waits for the horizon and stops at the close', () => {
    // 90 days out: too early until day 30
    const early = firstInBand(market(Array.from({ length: 60 }, () => 0.96), { endMs: T0 + 90 * DAY, closedMs: T0 + 90 * DAY }), A)!;
    expect(early.tMs).toBe(T0 + 30 * DAY);
    // the only price in the band came after the market had closed
    expect(firstInBand(market([0.5, 0.5, 0.96], { closedMs: T0 + 2 * DAY }), A)).toBeUndefined();
  });
  it('does not look ahead: changing later prices or the result leaves every entry as it was', () => {
    const path = [0.5, 0.7, 0.94, 0.955, 0.962, 0.971, 0.985, 0.99];
    const base = market(path);
    const e = { touch: firstTouches(base, A).get(0.95)!, band: firstInBand(base, A)!, screen: firstScreened(base, A)! };
    for (const future of [[0.01, 0.01, 0.01, 0.01], [0.999, 0.999, 0.999, 0.999], [0.5, 0.2, 0.7, 0.955]]) {
      const alt = market([...path.slice(0, 4), ...future], { payoutYes: 0, closedMs: T0 + 9 * DAY });
      for (const [k, got] of [['touch', firstTouches(alt, A).get(0.95)!], ['band', firstInBand(alt, A)!], ['screen', firstScreened(alt, A)!]] as const) {
        const was = e[k];
        expect([k, got.tMs, got.ask, got.outcome, got.daysLeft]).toEqual([k, was.tMs, was.ask, was.outcome, was.daysLeft]);
      }
    }
  });
  it('the screen as it stands buys only markets that charge no fee', () => {
    expect(firstScreened(market([0.96, 0.97]), A)).toBeDefined();
    // half a point assumed, half a point required: any fee at all uses up the margin
    expect(firstScreened(market([0.96, 0.97], { feeRate: 0.01 }), A)).toBeUndefined();
    expect(firstScreened(market([0.96, 0.97], { sports: true }), A)).toBeUndefined();
  });
  it('holds one position per event, the earliest', () => {
    const a = firstInBand(market([0.5, 0.96], { id: 'a' }), A)!;
    const b = firstInBand(market([0.96], { id: 'b' }), A)!;
    expect(onePerEvent([a, b]).map(e => e.market)).toEqual(['b']);
  });
});

describe('edge', () => {
  const entry = (i: number, won: boolean, o: Partial<CarryEntry> = {}): CarryEntry => ({
    market: `m${i}`,
    event: `e${i}`,
    category: 'politics',
    tMs: T0,
    outcome: 'YES',
    mid: 0.965,
    ask: 0.97,
    daysLeft: 10,
    daysHeld: 10,
    feeRate: 0,
    payout: won ? 1 : 0,
    ...o,
  });
  it('is the win rate minus the price paid', () => {
    const r = edgeRow(Array.from({ length: 1000 }, (_, i) => entry(i, i % 50 !== 0)));
    expect(r.winRate).toBeCloseTo(0.98, 12);
    expect(r.edge).toBeCloseTo(0.01, 12);
    expect(r.losses).toBe(20);
    expect(r.low).toBeLessThan(0.01);
    expect(r.high).toBeGreaterThan(0.01);
  });
  it('does not call thirty wins in a row a certainty', () => {
    const r = edgeRow(Array.from({ length: 30 }, (_, i) => entry(i, true)));
    expect(r.edge).toBeCloseTo(0.03, 12);
    expect(r.low).toBeLessThan(-0.05);
    expect(r.netLow).toBeLessThan(0);
  });
  it('charges the fee, and a loss costs the whole stake', () => {
    expect(carryReturn(entry(0, true))).toBeCloseTo(0.03 / 0.97, 12);
    expect(carryReturn(entry(0, true, { feeRate: 0.05 }))).toBeLessThan(0.03 / 0.97);
    expect(carryReturn(entry(0, false))).toBe(-1);
  });
  it('judges an assumption by the interval', () => {
    expect(compareEdge({ n: 0, edge: 0, low: 0, high: 0 }, 0.005)).toBe('no data');
    expect(compareEdge({ n: 9, edge: -0.02, low: -0.03, high: 0.004 }, 0.005)).toBe('contradicts');
    expect(compareEdge({ n: 9, edge: 0.01, low: 0.002, high: 0.02 }, 0.005)).toBe('supports');
    expect(compareEdge({ n: 9, edge: 0.01, low: -0.001, high: 0.02 }, 0.005)).toBe('weakens');
    expect(compareEdge({ n: 9, edge: 0.004, low: 0.002, high: 0.006 }, 0.005)).toBe('weakens');
  });
});

describe('replayExit', () => {
  const plan = { outcome: 'YES' as const, entry: 0.5, targetPrice: 0.6, stopPrice: 0.45, timeStopMs: T0 + 5 * DAY };
  it('sells into the bid at the first trigger', () => {
    expect(replayExit(daily([0.5, 0.6, 0.61, 0.4]), T0, plan, 0.01)).toEqual({ tMs: T0 + 2 * DAY, price: 0.6, why: 'target' });
    expect(replayExit(daily([0.5, 0.45, 0.9]), T0, plan, 0.01)!.why).toBe('stop');
    expect(replayExit(daily([0.5, 0.52, 0.53, 0.52, 0.5, 0.51]), T0, plan, 0.01)!.why).toBe('time');
  });
  it('mirrors prices for NO', () => {
    const no = { ...plan, outcome: 'NO' as const };
    expect(replayExit(daily([0.5, 0.39]), T0, no, 0.01)!.why).toBe('target');
  });
  it('pays out at settlement and marks what is still open', () => {
    const hold = { ...plan, targetPrice: 0, stopPrice: 0, timeStopMs: 0 };
    expect(replayExit(daily([0.5, 0.7, 1]), T0, hold, 0.01, { tMs: T0 + 2 * DAY, payoutYes: 0 })).toEqual({ tMs: T0 + 2 * DAY, price: 0, why: 'resolved' });
    expect(replayExit(daily([0.5, 0.7]), T0, hold, 0.01)!.why).toBe('open');
    expect(replayExit(daily([0.5]), T0, hold, 0.01)).toBeUndefined();
  });
});
