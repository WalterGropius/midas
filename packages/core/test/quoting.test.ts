import { describe, expect, it } from 'vitest';
import {
  applyFill,
  fastMove,
  FLAT,
  markAtBid,
  QUOTE_POLICIES,
  rebuildPosition,
  replayQuotes,
  summarizeShadow,
  toYesPrint,
  type RestingQuote,
  type ShadowDay,
  type YesPrint,
} from '../src/quoting';

const sell = (tMs: number, price: number, size: number): YesPrint => ({ tMs, price, size, takerSide: 'SELL' });
const buy = (tMs: number, price: number, size: number): YesPrint => ({ tMs, price, size, takerSide: 'BUY' });
const bid = (o: Partial<RestingQuote> = {}): RestingQuote => ({ ref: 'q', outcome: 'YES', price: 0.4, size: 100, filledShares: 0, queueAhead: 50, placedMs: 0, ...o });

describe('policies', () => {
  it('compares at least three, under distinct ids', () => {
    expect(QUOTE_POLICIES.length).toBeGreaterThanOrEqual(3);
    expect(new Set(QUOTE_POLICIES.map(p => p.id)).size).toBe(QUOTE_POLICIES.length);
  });
});

describe('replayQuotes', () => {
  it('fills only what trades through the queue ahead of it', () => {
    const [p] = replayQuotes([bid()], [sell(1, 0.4, 30), sell(2, 0.4, 40), sell(3, 0.4, 10)]);
    expect(p.filledShares).toBeCloseTo(30, 9);
    expect(p.queueAhead).toBe(0);
    expect(p.firstFillMs).toBe(2);
  });

  it('never fills from takers on the other side, better prices, or prints before it was placed', () => {
    const [p] = replayQuotes([bid({ placedMs: 10, queueAhead: 0 })], [sell(5, 0.4, 500), buy(11, 0.4, 500), sell(12, 0.41, 500)]);
    expect(p.filledShares).toBe(0);
    expect(p.firstFillMs).toBeUndefined();
  });

  it('gives a bid on NO the takers who buy YES at one minus its price', () => {
    const [p] = replayQuotes([bid({ outcome: 'NO', price: 0.55, queueAhead: 10 })], [buy(1, 0.45, 60), sell(2, 0.45, 60)]);
    expect(p.filledShares).toBeCloseTo(50, 9);
  });

  it('reads a trade made in the NO token the same way as its YES mirror', () => {
    const t = toYesPrint('NO', { tMs: 1, price: 0.6, size: 80, takerSide: 'BUY' });
    expect(t).toEqual({ tMs: 1, price: 0.4, size: 80, takerSide: 'SELL' });
    expect(replayQuotes([bid()], [t])[0].filledShares).toBeCloseTo(30, 9);
  });

  it('carries on from a partial fill, never overfills, and stops when the policy steps aside', () => {
    const start = bid({ filledShares: 80, queueAhead: 0 });
    expect(replayQuotes([start], [sell(1, 0.4, 500)])[0].filledShares).toBe(100);
    expect(replayQuotes([start], [sell(5, 0.4, 500)], 4)[0].filledShares).toBe(80);
  });

  it('sorts a tape that arrived out of order', () => {
    const [p] = replayQuotes([bid()], [sell(9, 0.4, 60), sell(1, 0.4, 20)]);
    expect(p.firstFillMs).toBe(9);
    expect(p.filledShares).toBeCloseTo(30, 9);
  });
});

describe('fastMove', () => {
  const pts = [{ tMs: 0, p: 0.5 }, { tMs: 60_000, p: 0.51 }, { tMs: 100_000, p: 0.53 }, { tMs: 400_000, p: 0.55 }];
  it('finds when the window’s range first reaches the threshold', () => {
    expect(fastMove(pts, 0, 120_000, 0.03)).toBe(100_000);
  });
  it('ignores a move that had already happened, and a slow one', () => {
    expect(fastMove(pts, 100_000, 120_000, 0.03)).toBeUndefined();
    expect(fastMove(pts, 0, 10_000, 0.03)).toBeUndefined();
  });
  it('counts the price in force when the window opened', () => {
    expect(fastMove([{ tMs: 0, p: 0.5 }, { tMs: 900_000, p: 0.6 }], 0, 60_000, 0.1)).toBe(900_000);
  });
});

describe('position', () => {
  it('locks in a pair at one dollar and keeps the rest at cost', () => {
    let p = applyFill(FLAT, { outcome: 'YES', price: 0.4, shares: 100 });
    p = applyFill(p, { outcome: 'NO', price: 0.55, shares: 60 });
    expect(p.net).toBeCloseTo(40, 9);
    expect(p.realizedUsd).toBeCloseTo(60 * 0.05, 9);
    expect(p.basisUsd).toBeCloseTo(16, 9);
    p = applyFill(p, { outcome: 'NO', price: 0.65, shares: 100 });
    expect(p.net).toBeCloseTo(-60, 9);
    expect(p.realizedUsd).toBeCloseTo(3 - 40 * 0.05, 9);
    expect(p.basisUsd).toBeCloseTo(39, 9);
  });

  it('marks at the price a seller would get, not the midpoint', () => {
    expect(markAtBid({ net: 100, basisUsd: 40, realizedUsd: 0 }, 0.38, 0.42)).toBeCloseTo(-2, 9);
    expect(markAtBid({ net: -100, basisUsd: 55, realizedUsd: 0 }, 0.38, 0.42)).toBeCloseTo(3, 9);
    expect(markAtBid(FLAT, 0.38, 0.42)).toBe(0);
  });

  it('splits profit across days so that daily fills plus the last mark are the whole', () => {
    const fills = [
      { utcDay: 1, outcome: 'YES' as const, price: 0.4, shares: 100 },
      { utcDay: 2, outcome: 'NO' as const, price: 0.5, shares: 60 },
    ];
    const day1 = rebuildPosition(fills, [], 1);
    expect(markAtBid(day1, 0.35, 0.37)).toBeCloseTo(-5, 9);
    // day 2 pairs 60 off at 0.4 + 0.5 and still holds 40 at cost
    const day2 = rebuildPosition(fills, [{ utcDay: 1, inventoryShares: 100 }], 2);
    expect(day2.realizedUsd).toBeCloseTo(6, 9);
    expect(markAtBid(day2, 0.45, 0.47)).toBeCloseTo(2, 9);
    // day 3 has no fills: nothing realized, same cost
    const day3 = rebuildPosition(fills, [{ utcDay: 1, inventoryShares: 100 }, { utcDay: 2, inventoryShares: 40 }], 3);
    expect(day3).toMatchObject({ net: day2.net, basisUsd: day2.basisUsd, realizedUsd: 0 });
  });

  it('starts flat after a day that ended in resolution', () => {
    const fills = [{ utcDay: 1, outcome: 'YES' as const, price: 0.4, shares: 100 }];
    expect(rebuildPosition(fills, [{ utcDay: 1, inventoryShares: 0 }], 2)).toEqual(FLAT);
    // held over a day, settled on the next
    expect(rebuildPosition(fills, [{ utcDay: 1, inventoryShares: 100 }, { utcDay: 2, inventoryShares: 0 }], 3)).toEqual(FLAT);
  });
});

describe('summarizeShadow', () => {
  const row = (o: Partial<ShadowDay>): ShadowDay => ({ utcDay: 1, policy: 'a', conditionId: 'm', rewardUsd: 0, fillPnlUsd: 0, inventoryMarkUsd: 0, minutesQuoted: 1440, ...o });

  it('nets rewards, fills and the inventory mark, per policy, with the number of market-days', () => {
    const r = summarizeShadow([
      row({ rewardUsd: 5, fillPnlUsd: 1, inventoryMarkUsd: -9 }),
      row({ utcDay: 2, rewardUsd: 5, minutesQuoted: 720 }),
      row({ policy: 'b', rewardUsd: 2, inventoryMarkUsd: -1 }),
      row({ policy: 'b', utcDay: 2, inventoryMarkUsd: -3 }),
    ]);
    expect(r.map(x => x.policy)).toEqual(['a', 'b']);
    expect(r[0]).toMatchObject({ marketDays: 2, markets: 1, netUsd: 11, inventoryMarkUsd: 0, netPerMarketDay: 5.5, daysQuoted: 1.5 });
    // a mark is a level: yesterday's is not added to today's
    expect(r[1]).toMatchObject({ netUsd: -1, inventoryMarkUsd: -3 });
  });

  it('gives no interval for a handful of markets', () => {
    const [r] = summarizeShadow([row({ rewardUsd: 1 }), row({ rewardUsd: 1, conditionId: 'n' })]);
    expect(r.netPerMarketDay).toBe(1);
    expect(r.low).toBeUndefined();
  });

  it('widens the interval when the days belong to few markets', () => {
    const many = Array.from({ length: 40 }, (_, i) => row({ conditionId: `m${i}`, rewardUsd: i % 2 ? 4 : -2 }));
    const few = many.map((r, i) => ({ ...r, conditionId: `m${i % 6}`, utcDay: i }));
    const [a] = summarizeShadow(many);
    const [b] = summarizeShadow(few);
    expect(a.netPerMarketDay).toBeCloseTo(1, 9);
    expect(b.high! - b.low!).toBeGreaterThan(a.high! - a.low!);
  });
});
