import { describe, expect, it } from 'vitest';
import {
  applyFill,
  fastMove,
  FLAT,
  markAtBid,
  QUOTE_POLICIES,
  rebuildPosition,
  replayQuotes,
  SHADOW_RULES,
  summarizeShadow,
  type BookMoment,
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

  it('carries on from a partial fill, never overfills, and stops when the policy steps aside', () => {
    const start = bid({ filledShares: 80, queueAhead: 0 });
    expect(replayQuotes([start], [sell(1, 0.4, 500)])[0].filledShares).toBe(100);
    expect(replayQuotes([start], [sell(5, 0.4, 500)], 4)[0].filledShares).toBe(80);
  });

  it('fills when the book moves through the quote without a print', () => {
    const at = (tMs: number, bidP: number, askP: number, size = 40): BookMoment => ({ tMs, bids: [{ price: bidP, size }], asks: [{ price: askP, size }, { price: askP + 0.01, size: 500 }] });
    // an ask a tick above is no more than a touch
    expect(replayQuotes([bid()], [], Infinity, [at(1, 0.39, 0.41)])[0]).toMatchObject({ filledShares: 0, queueAhead: 50 });
    // an ask at our price would have traded with us; seen twice, it is still one offer
    expect(replayQuotes([bid()], [], Infinity, [at(5, 0.39, 0.4), at(6, 0.38, 0.4)])[0]).toMatchObject({ filledShares: 40, queueAhead: 0, firstFillMs: 5 });
    // everything through the price counts, up to the size of the quote, on top of what printed
    expect(replayQuotes([bid()], [sell(2, 0.39, 10)], Infinity, [at(3, 0.37, 0.39)])[0]).toMatchObject({ filledShares: 100, firstFillMs: 2 });
    // a bid on NO at 0.40 is an offer of YES at 0.60
    expect(replayQuotes([bid({ outcome: 'NO' })], [], Infinity, [at(1, 0.6, 0.61)])[0].filledShares).toBe(40);
    expect(replayQuotes([bid({ outcome: 'NO' })], [], Infinity, [at(1, 0.59, 0.61)])[0].filledShares).toBe(0);
    // not before it was placed, nor after the policy stepped aside
    expect(replayQuotes([bid({ placedMs: 9 })], [], Infinity, [at(9, 0.3, 0.31)])[0].filledShares).toBe(0);
    expect(replayQuotes([bid()], [], 8, [at(9, 0.3, 0.31)])[0].filledShares).toBe(0);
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
    expect(markAtBid({ net: 100, basisUsd: 40, realizedUsd: 0 }, 0.38, 0.42, 0)).toBeCloseTo(-2, 9);
    expect(markAtBid({ net: -100, basisUsd: 55, realizedUsd: 0 }, 0.38, 0.42, 0)).toBeCloseTo(3, 9);
    expect(markAtBid(FLAT, 0.38, 0.42, 0)).toBe(0);
  });

  it('charges the taker fee of getting out', () => {
    const fee = 100 * 0.05 * 0.38 * 0.62;
    expect(markAtBid({ net: 100, basisUsd: 40, realizedUsd: 0 }, 0.38, 0.42, 0.05)).toBeCloseTo(-2 - fee, 9);
    expect(markAtBid({ net: -100, basisUsd: 55, realizedUsd: 0 }, 0.38, 0.42, 0.05)).toBeCloseTo(3 - 100 * 0.05 * 0.58 * 0.42, 9);
  });

  it('splits profit across days so that daily fills plus the last mark are the whole', () => {
    const fills = [
      { utcDay: 1, outcome: 'YES' as const, price: 0.4, shares: 100 },
      { utcDay: 2, outcome: 'NO' as const, price: 0.5, shares: 60 },
    ];
    const day1 = rebuildPosition(fills, [], 1);
    expect(markAtBid(day1, 0.35, 0.37, 0)).toBeCloseTo(-5, 9);
    // day 2 pairs 60 off at 0.4 + 0.5 and still holds 40 at cost
    const day2 = rebuildPosition(fills, [{ utcDay: 1, inventoryShares: 100 }], 2);
    expect(day2.realizedUsd).toBeCloseTo(6, 9);
    expect(markAtBid(day2, 0.45, 0.47, 0)).toBeCloseTo(2, 9);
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
  /** 25 events over 30 days, `perEvent` markets each: enough for a verdict */
  const month = (net: (event: number, day: number) => number, perEvent = 1) =>
    Array.from({ length: 25 * 30 * perEvent }, (_, i) => {
      const [event, day] = [i % 25, Math.floor(i / 25) % 30];
      return row({ conditionId: `e${event}-m${Math.floor(i / 750)}`, utcDay: day, rewardUsd: net(event, day) });
    });
  const eventOf = (id: string) => id.split('-')[0];

  it('nets rewards, fills and the inventory mark, per policy', () => {
    const r = summarizeShadow([
      row({ rewardUsd: 5, fillPnlUsd: 1, inventoryMarkUsd: -9 }),
      row({ utcDay: 2, rewardUsd: 5, minutesQuoted: 720 }),
      row({ policy: 'b', rewardUsd: 2, inventoryMarkUsd: -1 }),
      row({ policy: 'b', utcDay: 2, inventoryMarkUsd: -3, minutesQuoted: 720 }),
    ]);
    expect(r.map(x => x.policy)).toEqual(['a', 'b']);
    expect(r[0]).toMatchObject({ marketDays: 1.5, markets: 1, days: 2, netUsd: 11, inventoryMarkUsd: 0 });
    // a mark is a level: yesterday's is not added to today's
    expect(r[1]).toMatchObject({ netUsd: -1, inventoryMarkUsd: -3 });
  });

  it('calls one hour on eight markets insufficient, and does not scale it to a day', () => {
    const [r] = summarizeShadow(Array.from({ length: 8 }, (_, i) => row({ conditionId: `m${i}`, rewardUsd: 1, minutesQuoted: 60 })));
    expect(r.verdict).toBe('insufficient data');
    expect(r.marketDays).toBeCloseTo(8 / 24, 9);
    expect(r).not.toHaveProperty('netPerMarketDay');
    expect(r.low).toBeUndefined();
  });

  it('needs days as well as markets', () => {
    const oneDay = Array.from({ length: 300 }, (_, i) => row({ conditionId: `m${i}`, rewardUsd: 1 }));
    expect(oneDay.length).toBeGreaterThan(SHADOW_RULES.minMarketDays);
    expect(summarizeShadow(oneDay)[0]).toMatchObject({ verdict: 'insufficient data', events: 300, days: 1 });
  });

  it('judges by the interval once there is enough', () => {
    expect(summarizeShadow(month(e => (e % 2 ? 4 : 2)), eventOf)[0]).toMatchObject({ verdict: 'edge', marketDays: 750, events: 25, days: 30 });
    expect(summarizeShadow(month(e => (e % 2 ? -4 : -2)), eventOf)[0].verdict).toBe('loses');
    expect(summarizeShadow(month(e => (e % 2 ? 4 : -4)), eventOf)[0].verdict).toBe('no edge shown');
  });

  it('counts markets of one event, and markets on one day, as one observation', () => {
    const byEvent = month(e => (e % 2 ? 5 : -3), 4);
    const width = (r: { low?: number; high?: number }) => r.high! - r.low!;
    const [grouped] = summarizeShadow(byEvent, eventOf);
    const [separate] = summarizeShadow(byEvent);
    expect(grouped).toMatchObject({ events: 25, markets: 100 });
    expect(separate.events).toBe(100);
    expect(width(grouped)).toBeGreaterThan(1.5 * width(separate));
    // good and bad days shared by every market: resampling events alone would show almost no doubt
    expect(width(summarizeShadow(month((_, d) => (d % 2 ? 5 : -3)), eventOf)[0])).toBeGreaterThan(1.5);
  });

  it('charges a policy for the time it stands aside', () => {
    const rows = month(() => 1);
    const half = rows.filter((_, i) => i % 2).map(r => ({ ...r, policy: 'b' }));
    const [a, b] = summarizeShadow([...rows, ...half], eventOf);
    expect(b.marketDays).toBe(a.marketDays);
    expect(b.netPerMarketDay).toBeCloseTo(0.5, 1);
  });
});
