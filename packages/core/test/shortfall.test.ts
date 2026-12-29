import { describe, expect, it } from 'vitest';
import { entryShortfall, executionRows, exitRows, fillMarkouts, stopGap, type JournalOrder, type JournalPosition } from '../src';

const MIN = 60_000;
const stamp = (min: number) => ({ microsSinceUnixEpoch: BigInt(min * MIN) * 1000n });
const NOW = 1000 * MIN;

const order = (o: Partial<JournalOrder> = {}): JournalOrder => ({
  ref: 'o', sessionId: 1n, conditionId: '0xa', outcome: 'YES', side: 'BUY', price: 0.52, status: 'filled', mode: 'paper', filledSize: 100, avgFillPrice: 0.51, feeUsd: 1,
  strategy: 'reaction', stopPrice: 0.4, refPrice: 0.5, exitReason: '', createdAt: stamp(0), updatedAt: stamp(0), ...o,
});
const sale = (o: Partial<JournalOrder> = {}) => order({ ref: 's', side: 'SELL', price: 0.3, refPrice: 0.39, avgFillPrice: 0.37, exitReason: 'stop', createdAt: stamp(9), updatedAt: stamp(9), ...o });
const position = (o: Partial<JournalPosition> = {}): JournalPosition => ({
  sessionId: 1n, conditionId: '0xa', outcome: 'YES', shares: 0, mode: 'paper', strategy: 'reaction', closed: true, realizedPnlUsd: -1, eventId: '', openedAt: stamp(1), updatedAt: stamp(10), ...o,
});
const rows = (orders: JournalOrder[], o: Partial<Parameters<typeof executionRows>[0]> = {}) => executionRows({ orders, positions: [], barsOf: () => [], nowMs: NOW, ...o });

describe('planned against filled', () => {
  it('charges a buy for every point above its offer, and for the fee', () => {
    const s = entryShortfall(order());
    expect(s.points).toBeCloseTo(0.01, 12);
    expect(s.slippageUsd).toBeCloseTo(1, 9);
    expect(s.totalUsd).toBeCloseTo(2, 9);
    expect(entryShortfall(order({ avgFillPrice: 0.49 })).points).toBeLessThan(0);
  });

  it('measures how far a stop slipped, and leaves other exits out', () => {
    expect(stopGap(sale())).toBeCloseTo(0.03, 12);
    const [r] = rows([order(), sale(), sale({ avgFillPrice: 0.3 }), sale({ avgFillPrice: 0.01, exitReason: 'time' })]);
    expect(r).toMatchObject({ mode: 'paper', strategy: 'reaction', entries: 1, stops: 2, makerFills: 0 });
    expect(r.meanStopGap).toBeCloseTo(0.065, 12);
    expect(r.worstStopGap).toBeCloseTo(0.1, 12);
  });

  it('keeps modes and strategies apart, and skips orders without a decision price', () => {
    const r = rows([order(), order({ mode: 'live', avgFillPrice: 0.5 }), order({ strategy: 'value' }), order({ refPrice: 0 }), order({ filledSize: 0 })]);
    expect(r.map(x => [x.mode, x.strategy, x.entries])).toEqual([['live', 'reaction', 1], ['paper', 'reaction', 1], ['paper', 'value', 1]]);
  });
});

describe('after a resting fill', () => {
  const bars = (...at: [number, number][]) => at.map(([min, close]) => ({ tsMs: min * MIN, close }));

  it('is negative when the price went against the side that was bought', () => {
    const path = bars([4, 0.45], [58, 0.6]);
    const yes = fillMarkouts({ outcome: 'YES', price: 0.48, atMs: 0 }, path, NOW);
    expect(yes[0]).toBeCloseTo(-0.03, 12);
    expect(yes[1]).toBeCloseTo(0.12, 12);
    const no = fillMarkouts({ outcome: 'NO', price: 0.52, atMs: 0 }, path, NOW);
    expect(no[0]).toBeCloseTo(0.03, 12);
    expect(no[1]).toBeCloseTo(-0.12, 12);
  });

  it('is unknown before the horizon, and where the last price is old or from later', () => {
    expect(fillMarkouts({ outcome: 'YES', price: 0.48, atMs: 0 }, bars([4, 0.45]), 4.5 * MIN)).toEqual([undefined, undefined]);
    // the bar that starts at minute 5 closes after the horizon
    expect(fillMarkouts({ outcome: 'YES', price: 0.48, atMs: 0 }, bars([-1, 0.4], [5, 0.45]), NOW)).toEqual([undefined, undefined]);
  });

  it('counts only buys that waited under the offer, from the moment they were hit', () => {
    const resting = order({ strategy: 'value', price: 0.48, avgFillPrice: 0.48, updatedAt: stamp(200) });
    const path = bars([104, 0.45], [204, 0.6]);
    // the position it opened dates the fill, even when the order ended much later
    const [first] = rows([resting, order({ strategy: 'value' })], { positions: [position({ openedAt: stamp(100) })], barsOf: () => path });
    expect(first.makerFills).toBe(1);
    expect(first.markoutShort).toMatchObject({ n: 1 });
    expect(first.markoutShort!.mean).toBeCloseTo(-0.03, 12);
    expect(rows([resting], { barsOf: () => path })[0].markoutShort!.mean).toBeCloseTo(0.12, 12);
    // cancelled after a part of it, on top of a position that was there before: no known time
    expect(rows([{ ...resting, status: 'cancelled' }], { barsOf: () => path })[0].makerFills).toBe(0);
  });

  it('takes live fills one by one from the venue records', () => {
    const live = order({ mode: 'live', price: 0.48 });
    const fill = (min: number, price: number) => ({ orderRef: 'o', shares: 1, price, bookedAt: stamp(min) });
    const [r] = rows([live], { venueFills: [fill(0, 0.48), fill(100, 0.47)], barsOf: () => bars([4, 0.45], [104, 0.45]) });
    expect(r.makerFills).toBe(2);
    expect(r.markoutShort!.mean).toBeCloseTo(-0.025, 12);
  });
});

describe('exits by reason', () => {
  it('names the sale that closed the position, whatever sold part of it before', () => {
    const orders = [order(), sale({ filledSize: 40, exitReason: 'target', createdAt: stamp(5) }), sale({ filledSize: 60 })];
    expect(exitRows(orders, [position()])).toEqual([{ mode: 'paper', strategy: 'reaction', reason: 'stop', closed: 1, wins: 0, realizedUsd: -1 }]);
  });

  it('sees a settlement in the shares that were never sold', () => {
    const earlier = [order(), sale()];
    const settled = [order({ ref: 'o2', createdAt: stamp(20) }), sale({ ref: 's2', filledSize: 30, exitReason: 'reflex', createdAt: stamp(25) })];
    const ps = [position(), position({ openedAt: stamp(21), updatedAt: stamp(30), realizedPnlUsd: 5 })];
    expect(exitRows([...earlier, ...settled], ps).map(r => [r.reason, r.realizedUsd])).toEqual([['resolution', 5], ['stop', -1]]);
  });

  it('does not take an open position for a settled one', () => {
    const ps = [position(), position({ openedAt: stamp(21), closed: false, shares: 100 })];
    expect(exitRows([order(), sale(), order({ ref: 'o2', createdAt: stamp(20) })], ps)).toMatchObject([{ reason: 'stop', closed: 1 }]);
  });
});
