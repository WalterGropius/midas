import { describe, expect, it } from 'vitest';
import {
  REWARD_MIN_PAYOUT_USD,
  bookScore,
  estimateReward,
  estimateRewardShare,
  orderScore,
  planRewardQuotes,
  qMin,
  quoteSetScore,
  rewardBand,
  singleSidedScores,
  type QuotePlanInput,
  type RewardMarket,
  type RewardQuote,
} from '../src/rewards';

const market: RewardMarket = { mid: 0.5, maxSpread: 0.03, minSize: 50 };

function allFinite(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(allFinite);
  if (value && typeof value === 'object') return Object.values(value).every(allFinite);
  return true;
}

describe('orderScore', () => {
  it('is ((v − s) / v)² × size', () => {
    expect(orderScore(0.03, 0.01, 100)).toBeCloseTo((2 / 3) ** 2 * 100, 9);
    expect(orderScore(0.03, 0, 100)).toBeCloseTo(100, 9);
    expect(orderScore(0.03, 0.015, 200)).toBeCloseTo(50, 9);
  });
  it('scores 0 at or beyond the band and on the far side of the midpoint', () => {
    expect(orderScore(0.03, 0.03, 100)).toBe(0);
    expect(orderScore(0.03, 0.05, 100)).toBe(0);
    expect(orderScore(0.03, -0.01, 100)).toBe(0);
  });
  it('scores 0 below min size and exactly qualifies at it', () => {
    expect(orderScore(0.03, 0.01, 49, 50)).toBe(0);
    expect(orderScore(0.03, 0.01, 50, 50)).toBeGreaterThan(0);
  });
  it('applies the multiplier and survives bad input', () => {
    expect(orderScore(0.03, 0, 100, 0, 2)).toBeCloseTo(200, 9);
    for (const args of [
      [0, 0.01, 100],
      [NaN, 0.01, 100],
      [0.03, NaN, 100],
      [0.03, 0.01, Infinity],
      [0.03, 0.01, -5],
      [Infinity, 0.01, 100],
    ] as const) {
      expect(orderScore(args[0], args[1], args[2])).toBe(0);
    }
  });
});

describe('qMin', () => {
  it('takes the smaller side when the book is balanced enough', () => {
    expect(qMin(100, 80, 0.5)).toBe(80);
  });
  it('credits a third of the larger side inside [0.10, 0.90]', () => {
    expect(qMin(90, 0, 0.5)).toBeCloseTo(30, 9);
    expect(qMin(90, 10, 0.5)).toBeCloseTo(30, 9);
    expect(qMin(0, 90, 0.1)).toBeCloseTo(30, 9);
    expect(qMin(0, 90, 0.9)).toBeCloseTo(30, 9);
  });
  it('requires two sides outside that range', () => {
    expect(qMin(90, 0, 0.05)).toBe(0);
    expect(qMin(90, 10, 0.95)).toBe(10);
    expect(singleSidedScores(0.0999)).toBe(false);
  });
  it('never returns NaN', () => {
    expect(qMin(NaN, 10, 0.5)).toBeCloseTo(10 / 3, 9);
    expect(qMin(10, 10, NaN)).toBe(0);
    expect(qMin(-5, Infinity, 0.5)).toBe(0);
  });
});

describe('quoteSetScore', () => {
  it('puts a YES bid in Q_one and a NO bid in Q_two', () => {
    const quotes: RewardQuote[] = [
      { token: 'YES', side: 'BUY', price: 0.49, size: 100 },
      { token: 'NO', side: 'BUY', price: 0.485, size: 100 },
    ];
    const s = quoteSetScore(quotes, market);
    expect(s.qOne).toBeCloseTo((2 / 3) ** 2 * 100, 6);
    expect(s.qTwo).toBeCloseTo(0.5 ** 2 * 100, 6);
    expect(s.qMin).toBeCloseTo(25, 6);
  });
  it('measures a NO quote against the NO midpoint', () => {
    const m: RewardMarket = { mid: 0.3, maxSpread: 0.04, minSize: 0 };
    const s = quoteSetScore([{ token: 'NO', side: 'BUY', price: 0.68, size: 10 }], m);
    expect(s.qOne).toBe(0);
    expect(s.qTwo).toBeCloseTo(0.5 ** 2 * 10, 6);
  });
  it('treats a NO sell like a YES bid and a YES sell like a NO bid', () => {
    const s = quoteSetScore(
      [
        { token: 'NO', side: 'SELL', price: 0.51, size: 100 },
        { token: 'YES', side: 'SELL', price: 0.51, size: 100 },
      ],
      market
    );
    expect(s.qOne).toBeCloseTo(s.qTwo, 9);
    expect(s.qOne).toBeCloseTo((2 / 3) ** 2 * 100, 6);
  });
  it('ignores undersized and invalid quotes', () => {
    const s = quoteSetScore(
      [
        { token: 'YES', side: 'BUY', price: 0.49, size: 20 },
        { token: 'YES', side: 'BUY', price: NaN, size: 100 },
        { token: 'NO', side: 'BUY', price: 1.2, size: 100 },
      ],
      market
    );
    expect(s).toEqual({ qOne: 0, qTwo: 0, qMin: 0 });
  });
  it('returns zeros for an invalid market', () => {
    const q: RewardQuote[] = [{ token: 'YES', side: 'BUY', price: 0.49, size: 100 }];
    expect(quoteSetScore(q, { mid: NaN, maxSpread: 0.03, minSize: 0 }).qMin).toBe(0);
    expect(quoteSetScore(q, { mid: 0.5, maxSpread: 0, minSize: 0 }).qMin).toBe(0);
  });
});

describe('bookScore', () => {
  const book = {
    bids: [
      { price: 0.49, size: 300 },
      { price: 0.48, size: 900 },
      { price: 0.4, size: 5000 },
      { price: 0.495, size: 10 },
    ],
    asks: [
      { price: 0.51, size: 300 },
      { price: 0.6, size: 5000 },
    ],
  };
  it('counts only levels inside the band that reach min size', () => {
    const s = bookScore(book, market);
    expect(s.qOne).toBeCloseTo((2 / 3) ** 2 * 300 + (1 / 3) ** 2 * 900, 6);
    expect(s.qTwo).toBeCloseTo((2 / 3) ** 2 * 300, 6);
    expect(s.qMin).toBeCloseTo(s.qTwo, 6);
  });
  it('brackets the single-maker score', () => {
    const s = bookScore(book, market);
    expect(s.qMinLow).toBeCloseTo((s.qOne + s.qTwo) / 6, 6);
    expect(s.qMinHigh).toBeCloseTo((s.qOne + s.qTwo) / 2, 6);
    expect(s.qMinLow).toBeLessThanOrEqual(s.qMin);
    expect(s.qMinHigh).toBeGreaterThanOrEqual(s.qMin);
  });
  it('outside the range the total can be anywhere from 0 to the smaller side', () => {
    const s = bookScore(
      { bids: [{ price: 0.04, size: 500 }], asks: [{ price: 0.06, size: 200 }] },
      { mid: 0.05, maxSpread: 0.03, minSize: 0 }
    );
    expect(s.qMinLow).toBe(0);
    expect(s.qMinHigh).toBeCloseTo(Math.min(s.qOne, s.qTwo), 9);
  });
});

describe('estimateRewardShare / estimateReward', () => {
  const quotes: RewardQuote[] = [
    { token: 'YES', side: 'BUY', price: 0.49, size: 100 },
    { token: 'NO', side: 'BUY', price: 0.49, size: 100 },
  ];
  const book = { bids: [{ price: 0.49, size: 300 }], asks: [{ price: 0.51, size: 300 }] };

  it('is ours / (ours + competitors)', () => {
    const s = estimateRewardShare(quotes, book, market);
    expect(s.share).toBeCloseTo(0.25, 6);
    expect(s.shareLow).toBeLessThanOrEqual(s.share);
    expect(s.shareHigh).toBeGreaterThanOrEqual(s.share);
  });
  it('is the whole pool on an empty book and nothing without a score', () => {
    expect(estimateRewardShare(quotes, { bids: [], asks: [] }, market).share).toBe(1);
    const none = estimateRewardShare([], book, market);
    expect(none.share).toBe(0);
    expect(none.shareHigh).toBe(0);
    expect(estimateRewardShare([], { bids: [], asks: [] }, market).share).toBe(0);
  });
  it('converts the share to dollars per day and per minute', () => {
    const e = estimateReward(quotes, book, { ...market, dailyPoolUsd: 144 });
    expect(e.perDayUsd).toBeCloseTo(36, 6);
    expect(e.perMinuteUsd).toBeCloseTo(0.025, 9);
    expect(e.perDayLowUsd).toBeLessThanOrEqual(e.perDayUsd);
    expect(e.perDayHighUsd).toBeGreaterThanOrEqual(e.perDayUsd);
    expect(e.belowMinPayout).toBe(false);
  });
  it('scales the day by uptime and flags sub-minimum payouts', () => {
    const half = estimateReward(quotes, book, { ...market, dailyPoolUsd: 144 }, 0.5);
    expect(half.perDayUsd).toBeCloseTo(18, 6);
    const tiny = estimateReward(quotes, book, { ...market, dailyPoolUsd: 2 });
    expect(tiny.perDayUsd).toBeLessThan(REWARD_MIN_PAYOUT_USD);
    expect(tiny.belowMinPayout).toBe(true);
  });
  it('stays finite on garbage', () => {
    const e = estimateReward(
      [{ token: 'YES', side: 'BUY', price: NaN, size: Infinity }],
      { bids: [{ price: NaN, size: NaN }], asks: [{ price: 0.5, size: Infinity }] },
      { mid: NaN, maxSpread: -1, minSize: NaN, dailyPoolUsd: Infinity },
      NaN
    );
    expect(allFinite(e)).toBe(true);
    expect(e.perDayUsd).toBe(0);
  });
});

describe('rewardBand', () => {
  it('converts cents to price units', () => {
    expect(rewardBand(3.5)).toBeCloseTo(0.035, 12);
    expect(rewardBand(NaN)).toBe(0);
    expect(rewardBand(-1)).toBe(0);
  });
});

describe('planRewardQuotes', () => {
  const base: QuotePlanInput = {
    mid: 0.5,
    tick: 0.01,
    maxSpread: 0.04,
    minSize: 50,
    budgetPerSideUsd: 100,
    yesShares: 0,
    noShares: 0,
    inventoryCapShares: 500,
  };

  it('bids both tokens at mid − d, both as buys', () => {
    const p = planRewardQuotes(base);
    expect(p.reasons).toEqual([]);
    expect(p.yes).toMatchObject({ token: 'YES', side: 'BUY', price: 0.48 });
    expect(p.no).toMatchObject({ token: 'NO', side: 'BUY', price: 0.48 });
    expect(p.yes!.size).toBeCloseTo(208.33, 2);
    expect(p.yes!.costUsd).toBeLessThanOrEqual(100);
    expect(p.qMin).toBeCloseTo(0.25 * p.yes!.size, 4);
  });
  it('uses each token own midpoint', () => {
    const p = planRewardQuotes({ ...base, mid: 0.3 });
    expect(p.yes!.price).toBeCloseTo(0.28, 9);
    expect(p.no!.price).toBeCloseTo(0.68, 9);
  });
  it('honours the distance fraction and rounds away from the midpoint', () => {
    const p = planRewardQuotes({ ...base, mid: 0.505, distanceFrac: 0.25 });
    // YES: 0.505 − 0.01 = 0.495 → 0.49; NO: 0.495 − 0.01 = 0.485 → 0.48
    expect(p.yes!.price).toBeCloseTo(0.49, 9);
    expect(p.no!.price).toBeCloseTo(0.48, 9);
    expect(p.yes!.spread).toBeLessThan(base.maxSpread);
  });
  it('steps back inside the band when rounding would leave it', () => {
    const p = planRewardQuotes({ ...base, mid: 0.505, maxSpread: 0.012, distanceFrac: 0.9 });
    // YES target 0.4942 → 0.49 is 0.015 away (outside) → 0.50
    expect(p.yes!.price).toBeCloseTo(0.5, 9);
    expect(p.yes!.spread).toBeLessThan(0.012);
  });
  it('declines when no tick fits inside the band', () => {
    const p = planRewardQuotes({ ...base, mid: 0.5, tick: 0.01, maxSpread: 0.005, distanceFrac: 1 });
    expect(p.yes).toBeNull();
    expect(p.no).toBeNull();
    expect(p.reasons.join(' ')).toMatch(/band too tight for tick/);
    expect(p.qMin).toBe(0);
  });
  it('never crosses the book', () => {
    const p = planRewardQuotes({ ...base, bestBid: 0.47, bestAsk: 0.48 });
    expect(p.yes!.price).toBeCloseTo(0.47, 9);
    // NO best ask is 1 − 0.47 = 0.53, so the NO bid is unaffected
    expect(p.no!.price).toBeCloseTo(0.48, 9);
    const q = planRewardQuotes({ ...base, maxSpread: 0.05, bestBid: 0.53, bestAsk: 0.54 });
    expect(q.no!.price).toBeCloseTo(0.46, 9);
    expect(q.no!.price).toBeLessThan(1 - 0.53);
  });
  it('never bids at the midpoint itself', () => {
    const p = planRewardQuotes({ ...base, distanceFrac: 0 });
    expect(p.yes!.price).toBeCloseTo(0.49, 9);
    expect(p.no!.price).toBeCloseTo(0.49, 9);
  });
  it('declines a side that could only post outside the band', () => {
    const p = planRewardQuotes({ ...base, bestBid: 0.4, bestAsk: 0.45 });
    expect(p.yes).toBeNull();
    expect(p.reasons.join(' ')).toMatch(/YES: would cross the book/);
    expect(p.no).not.toBeNull();
  });
  it('declines a side whose budget cannot reach min size', () => {
    const p = planRewardQuotes({ ...base, budgetPerSideUsd: 10 });
    expect(p.yes).toBeNull();
    expect(p.no).toBeNull();
    expect(p.reasons.every(r => /below min size 50/.test(r))).toBe(true);
    expect(p.reasons).toHaveLength(2);
  });
  it('suppresses the side at its inventory cap and keeps the other', () => {
    const p = planRewardQuotes({ ...base, yesShares: 500 });
    expect(p.yes).toBeNull();
    expect(p.no).not.toBeNull();
    expect(p.reasons).toContain('YES: inventory at cap');
    expect(p.qMin).toBeGreaterThan(0);
    const q = planRewardQuotes({ ...base, noShares: 700 });
    expect(q.no).toBeNull();
    expect(q.yes).not.toBeNull();
  });
  it('nets YES against NO before applying the cap', () => {
    const p = planRewardQuotes({ ...base, yesShares: 600, noShares: 600 });
    expect(p.yes).not.toBeNull();
    expect(p.no).not.toBeNull();
  });
  it('skews the side that adds inventory away and sizes it into the room left', () => {
    const p = planRewardQuotes({ ...base, yesShares: 400, distanceFrac: 0.25, inventorySkew: 1.5 });
    // d = 0.01 × (1 + 1.5 × 0.8) = 0.022 → 0.47
    expect(p.yes!.price).toBeCloseTo(0.47, 9);
    expect(p.yes!.size).toBeCloseTo(100, 6);
    expect(p.no!.price).toBeCloseTo(0.49, 9);
    expect(p.no!.size).toBeCloseTo(204.08, 2);
    expect(400 + p.yes!.size).toBeLessThanOrEqual(500);
  });
  it('drops the side when the room under the cap is below min size', () => {
    const p = planRewardQuotes({ ...base, yesShares: 470 });
    expect(p.yes).toBeNull();
    expect(p.reasons.join(' ')).toMatch(/YES: room under the inventory cap is below min size/);
  });
  it('declines everything when only one side fits and the midpoint is extreme', () => {
    const p = planRewardQuotes({ ...base, mid: 0.95, tick: 0.01, budgetPerSideUsd: 20, minSize: 50 });
    // $20 buys 21 YES at 0.93 (too small) but 666 NO at 0.03
    expect(p.yes).toBeNull();
    expect(p.no).toBeNull();
    expect(p.qMin).toBe(0);
    expect(p.reasons.join(' ')).toMatch(/mid outside \[0\.10, 0\.90\] and only one side/);
  });
  it('quotes both sides at an extreme midpoint when both fit', () => {
    const p = planRewardQuotes({ ...base, mid: 0.95, budgetPerSideUsd: 200, inventoryCapShares: 10_000 });
    expect(p.yes!.price).toBeCloseTo(0.93, 9);
    expect(p.no!.price).toBeCloseTo(0.03, 9);
    expect(p.qMin).toBeGreaterThan(0);
  });
  it('gives a reason for every invalid input', () => {
    const bad: [Partial<QuotePlanInput>, RegExp][] = [
      [{ mid: NaN }, /midpoint/],
      [{ mid: 1 }, /midpoint/],
      [{ tick: 0 }, /tick/],
      [{ maxSpread: Infinity }, /band/],
      [{ minSize: NaN }, /min size/],
      [{ budgetPerSideUsd: 0 }, /budget/],
      [{ budgetPerSideUsd: Infinity }, /budget/],
      [{ inventoryCapShares: 0 }, /cap/],
      [{ yesShares: NaN }, /inventory/],
    ];
    for (const [patch, why] of bad) {
      const p = planRewardQuotes({ ...base, ...patch });
      expect(p.yes).toBeNull();
      expect(p.no).toBeNull();
      expect(p.reasons.join(' ')).toMatch(why);
      expect(allFinite(p)).toBe(true);
    }
  });
  it('returns finite, on-tick, in-band prices across a sweep', () => {
    for (const mid of [0.02, 0.1, 0.137, 0.5, 0.731, 0.9, 0.985]) {
      for (const tick of [0.01, 0.001]) {
        for (const distanceFrac of [0, 0.3, 0.99, 1]) {
          const p = planRewardQuotes({ ...base, mid, tick, distanceFrac, maxSpread: 0.035, budgetPerSideUsd: 500, inventoryCapShares: 1e6 });
          expect(allFinite(p)).toBe(true);
          for (const q of [p.yes, p.no]) {
            if (!q) continue;
            expect(q.price).toBeGreaterThan(0);
            expect(q.price).toBeLessThan(1);
            expect(Math.abs(q.price / tick - Math.round(q.price / tick))).toBeLessThan(1e-6);
            expect(q.spread).toBeGreaterThan(0);
            expect(q.spread).toBeLessThan(0.035);
            expect(q.size).toBeGreaterThanOrEqual(50);
          }
        }
      }
    }
  });
});
