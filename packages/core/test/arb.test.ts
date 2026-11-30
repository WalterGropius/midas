import { describe, expect, it } from 'vitest';
import { annualizedReturn, basketBreakLoss, basketPayout, makeFeeFn, planBasket, screenBaskets, type BasketLeg } from '../src';

const leg = (id: string, ...levels: [number, number][]): BasketLeg => ({ id, asks: levels.map(([price, size]) => ({ price, size })) });
const base = { budgetUsd: 1e9, minProfitPerSet: 0, hurdleReturn: 0 };

describe('basket arbitrage', () => {
  it('pays 1 per YES set and n − 1 per NO set', () => {
    expect(basketPayout('yes', 5)).toBe(1);
    expect(basketPayout('no', 5)).toBe(4);
  });

  it('buys YES on every outcome when the asks sum under 1', () => {
    const plan = planBasket({ ...base, kind: 'yes', legs: [leg('a', [0.3, 100]), leg('b', [0.3, 100]), leg('c', [0.35, 100])] });
    expect(plan.reason).toBe('ok');
    expect(plan.sets).toBe(100);
    expect(plan.costUsd).toBeCloseTo(95, 9);
    expect(plan.profitUsd).toBeCloseTo(5, 9);
    expect(plan.roi).toBeCloseTo(5 / 95, 9);
    expect(plan.legs.map(l => l.limitPrice)).toEqual([0.3, 0.3, 0.35]);
    // every leg holds the same number of shares: the basket is hedged
    expect(new Set(plan.legs.map(l => l.shares)).size).toBe(1);
  });

  it('refuses when the set costs the payout or more', () => {
    const plan = planBasket({ ...base, kind: 'yes', legs: [leg('a', [0.5, 100]), leg('b', [0.5, 100])] });
    expect(plan.sets).toBe(0);
    expect(plan.topCostPerSet).toBeCloseTo(1, 9);
  });

  it('stops at the depth where the marginal set stops paying', () => {
    // first 50 sets cost 0.90, the next 50 cost 1.02: only the first tranche is bought
    const plan = planBasket({ ...base, kind: 'yes', legs: [leg('a', [0.4, 50], [0.52, 50]), leg('b', [0.5, 200])] });
    expect(plan.sets).toBe(50);
    expect(plan.profitUsd).toBeCloseTo(5, 9);
  });

  it('walks deeper levels while they still clear, and reports the worst price as the limit', () => {
    const plan = planBasket({ ...base, kind: 'yes', legs: [leg('a', [0.4, 50], [0.45, 50]), leg('b', [0.5, 200])] });
    expect(plan.sets).toBe(100);
    expect(plan.costUsd).toBeCloseTo(50 * 0.9 + 50 * 0.95, 9);
    expect(plan.legs[0].limitPrice).toBe(0.45);
    expect(plan.legs[0].avgPrice).toBeCloseTo(0.425, 9);
  });

  it('buys NO on every outcome when the YES bids sum past 1', () => {
    // NO asks 0.58 + 0.60 + 0.75 = 1.93 for a guaranteed 2
    const plan = planBasket({ ...base, kind: 'no', legs: [leg('a', [0.58, 40]), leg('b', [0.6, 40]), leg('c', [0.75, 40])] });
    expect(plan.reason).toBe('ok');
    expect(plan.payoutPerSet).toBe(2);
    expect(plan.sets).toBe(40);
    expect(plan.profitUsd).toBeCloseTo(40 * 0.07, 9);
  });

  it('counts taker fees on every leg', () => {
    const fee = makeFeeFn(0.05, 'pq');
    const legs = [leg('a', [0.48, 100]), leg('b', [0.48, 100])].map(l => ({ ...l, fee }));
    // 0.96 + 2 × 0.05 × 0.48 × 0.52 = 0.98496
    const plan = planBasket({ ...base, kind: 'yes', legs });
    expect(plan.topCostPerSet).toBeCloseTo(0.98496, 9);
    expect(plan.feeUsd).toBeCloseTo(100 * 2 * 0.05 * 0.48 * 0.52, 9);
    expect(plan.profitUsd).toBeCloseTo(100 * (1 - 0.98496), 9);
    // the same books are not an arbitrage once the fee eats the gap
    const dear = [leg('a', [0.49, 100]), leg('b', [0.49, 100])].map(l => ({ ...l, fee }));
    expect(planBasket({ ...base, kind: 'yes', legs: dear }).sets).toBe(0);
  });

  it('applies the time-value hurdle and the per-set floor', () => {
    const legs = [leg('a', [0.49, 100]), leg('b', [0.49, 100])];
    // 2.04% locked return clears a 1% hurdle but not a 3% one
    expect(planBasket({ ...base, kind: 'yes', legs, hurdleReturn: 0.01 }).sets).toBe(100);
    expect(planBasket({ ...base, kind: 'yes', legs, hurdleReturn: 0.03 }).sets).toBe(0);
    expect(planBasket({ ...base, kind: 'yes', legs, minProfitPerSet: 0.03 }).sets).toBe(0);
  });

  it('respects budget, set cap, size step and venue minimum', () => {
    const legs = [leg('a', [0.3, 1000]), leg('b', [0.6, 1000])];
    const byBudget = planBasket({ ...base, kind: 'yes', legs, budgetUsd: 45 });
    expect(byBudget.sets).toBe(50);
    expect(byBudget.costUsd).toBeLessThanOrEqual(45 + 1e-9);
    expect(planBasket({ ...base, kind: 'yes', legs, maxSets: 12.345 }).sets).toBe(12.34);
    const tiny = planBasket({ ...base, kind: 'yes', legs: legs.map(l => ({ ...l, minShares: 5 })), budgetUsd: 2 });
    expect(tiny.sets).toBe(0);
    expect(tiny.reason).toContain('minimum');
  });

  it('refuses an empty leg: a basket missing an outcome is a bet, not an arbitrage', () => {
    const plan = planBasket({ ...base, kind: 'yes', legs: [leg('a', [0.3, 100]), leg('b')] });
    expect(plan.sets).toBe(0);
    expect(plan.reason).toContain('no asks');
  });

  it('never plans a basket that loses in any outcome', () => {
    // randomized books: whenever a plan exists, cost < guaranteed payout
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let t = 0; t < 300; t++) {
      const n = 2 + Math.floor(rnd() * 5);
      const kind = rnd() < 0.5 ? 'yes' : 'no';
      const fee = makeFeeFn(rnd() * 0.07, 'pq');
      const legs: BasketLeg[] = Array.from({ length: n }, (_, i) => {
        const centre = kind === 'yes' ? 1 / n : 1 - 1 / n;
        const p0 = Math.min(0.97, Math.max(0.02, centre + (rnd() - 0.6) * 0.08));
        return { id: String(i), fee, asks: [0, 1, 2].map(k => ({ price: Math.min(0.99, p0 + k * 0.01), size: 10 + rnd() * 200 })) };
      });
      const plan = planBasket({ kind, legs, budgetUsd: 50 + rnd() * 500, minProfitPerSet: 0.002, hurdleReturn: 0.005 });
      if (plan.sets === 0) continue;
      expect(plan.costUsd).toBeLessThan(plan.sets * plan.payoutPerSet);
      expect(plan.profitUsd / plan.sets).toBeGreaterThanOrEqual(0.002 - 1e-9);
      for (const l of plan.legs) expect(l.shares).toBe(plan.sets);
    }
  });

  it('sizes the damage if the structure fails', () => {
    // exhaustiveness fails → a YES basket loses everything it cost
    expect(basketBreakLoss('yes', 100, 95, 5)).toBe(95);
    // exclusivity fails (two YES) → a NO basket is one dollar per set short
    expect(basketBreakLoss('no', 40, 77.2, 2.8)).toBeCloseTo(37.2, 9);
  });

  it('screens from quotes before fetching books', () => {
    const under = screenBaskets([{ bid: 0.28, ask: 0.3 }, { bid: 0.28, ask: 0.3 }, { bid: 0.33, ask: 0.35 }]);
    expect(under.yes).toBe(true);
    expect(under.no).toBe(false);
    const over = screenBaskets([{ bid: 0.42, ask: 0.44 }, { bid: 0.4, ask: 0.42 }, { bid: 0.25, ask: 0.27 }]);
    expect(over.no).toBe(true);
    expect(over.yes).toBe(false);
    // a leg without quotes rules the event out
    expect(screenBaskets([{ bid: NaN, ask: NaN }, { bid: 0.2, ask: 0.3 }]).yes).toBe(false);
    expect(screenBaskets([{ bid: 0.9, ask: 0.95 }]).no).toBe(false);
  });

  it('annualizes a locked return', () => {
    expect(annualizedReturn(0.01, 10)).toBeCloseTo(0.365, 9);
    expect(annualizedReturn(0.01, 0)).toBeCloseTo(3.65, 9);
  });
});
