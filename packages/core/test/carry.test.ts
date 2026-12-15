import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CARRY_LIMITS,
  carryAnnualYield,
  carryBreakEvenProb,
  carryCostPerShare,
  carryMargin,
  carryNetYield,
  screenCarry,
  sizeCarry,
  type CarryCandidate,
} from '../src/carry';

describe('yield', () => {
  it('is (1 − p) / p as maker', () => {
    expect(carryNetYield(0.96)).toBeCloseTo(0.04 / 0.96, 12);
    expect(carryCostPerShare(0.96)).toBe(0.96);
  });
  it('pays the taker fee rate × p × (1 − p) on entry', () => {
    const cost = 0.96 + 0.05 * 0.96 * 0.04;
    expect(carryCostPerShare(0.96, 0.05)).toBeCloseTo(cost, 12);
    expect(carryNetYield(0.96, 0.05)).toBeCloseTo((1 - cost) / cost, 12);
    expect(carryNetYield(0.96, 0.05)).toBeLessThan(carryNetYield(0.96));
  });
  it('annualizes simply', () => {
    expect(carryAnnualYield(0.98, 30)).toBeCloseTo(((0.02 / 0.98) * 365) / 30, 12);
    expect(carryAnnualYield(0.98, 0.25)).toBeCloseTo(carryAnnualYield(0.98, 1), 12);
  });
  it('returns 0 for invalid inputs', () => {
    for (const p of [0, 1, -0.2, 1.3, NaN, Infinity]) {
      expect(carryCostPerShare(p)).toBe(0);
      expect(carryNetYield(p)).toBe(0);
      expect(carryAnnualYield(p, 10)).toBe(0);
    }
    expect(carryNetYield(0.96, -0.01)).toBe(0);
    expect(carryNetYield(0.96, NaN)).toBe(0);
    for (const d of [0, -3, NaN, Infinity]) expect(carryAnnualYield(0.96, d)).toBe(0);
  });
});

describe('break-even', () => {
  it('is the cost of a share', () => {
    expect(carryBreakEvenProb(0.97)).toBeCloseTo(0.97, 12);
    expect(carryBreakEvenProb(0.97, 0.05)).toBeCloseTo(0.97 + 0.05 * 0.97 * 0.03, 12);
  });
  it('makes expected value zero', () => {
    const q = carryBreakEvenProb(0.97, 0.05);
    const cost = carryCostPerShare(0.97, 0.05);
    expect(q * 1 - cost).toBeCloseTo(0, 12);
  });
  it('is 1 for invalid inputs, so nothing clears it', () => {
    expect(carryBreakEvenProb(NaN)).toBe(1);
    expect(carryBreakEvenProb(1.5)).toBe(1);
    expect(carryBreakEvenProb(0.97, -1)).toBe(1);
  });
  it('margin is assumed probability minus break-even', () => {
    expect(carryMargin(0.99, 0.97)).toBeCloseTo(0.02, 12);
    expect(carryMargin(0.96, 0.97)).toBeCloseTo(-0.01, 12);
    expect(carryMargin(NaN, 0.97)).toBe(0);
    expect(carryMargin(1.2, 0.97)).toBe(0);
    expect(carryMargin(0.99, NaN)).toBe(0);
  });
  it('one loss costs many wins', () => {
    // at 97¢ a win earns about 3.1% of stake, so a loss takes about 32 wins to repay
    expect(1 / carryNetYield(0.97)).toBeGreaterThan(30);
  });
});

describe('screenCarry', () => {
  const good: CarryCandidate = { price: 0.97, daysToResolution: 14, winProb: 0.99 };

  it('accepts a candidate inside every limit', () => {
    const s = screenCarry(good);
    expect(s.ok).toBe(true);
    expect(s.reasons).toEqual([]);
    expect(s.yieldAnnual).toBeCloseTo(carryAnnualYield(0.97, 14), 12);
    expect(s.breakEvenProb).toBeCloseTo(0.97, 12);
    expect(s.margin).toBeCloseTo(0.02, 12);
    expect(s.yieldNet).toBeCloseTo(carryNetYield(0.97), 12);
  });
  it('uses the documented defaults', () => {
    expect(DEFAULT_CARRY_LIMITS).toMatchObject({ minPrice: 0.95, maxPrice: 0.99, minDays: 2, maxDays: 60, allowSports: false });
  });
  it('rejects prices outside the window', () => {
    expect(screenCarry({ ...good, price: 0.94 }).reasons.join(' ')).toMatch(/price 0\.94 outside/);
    expect(screenCarry({ ...good, price: 0.995, winProb: 0.9999 }).reasons.join(' ')).toMatch(/price 0\.995 outside/);
    expect(screenCarry({ ...good, price: 0.95 }).ok).toBe(true);
    expect(screenCarry({ ...good, price: 0.94 }, { minPrice: 0.9 }).ok).toBe(true);
  });
  it('rejects holding periods outside the window', () => {
    expect(screenCarry({ ...good, daysToResolution: 1 }).reasons.join(' ')).toMatch(/1 days outside/);
    expect(screenCarry({ ...good, daysToResolution: 90 }).ok).toBe(false);
    expect(screenCarry({ ...good, daysToResolution: 2 }).ok).toBe(true);
  });
  it('rejects a thin annualized yield', () => {
    const s = screenCarry({ ...good, price: 0.99, daysToResolution: 60, winProb: 0.999 }, { minYieldAnnual: 0.1 });
    expect(s.ok).toBe(false);
    expect(s.reasons.join(' ')).toMatch(/annual yield/);
  });
  it('rejects when the fee eats the yield', () => {
    const s = screenCarry({ ...good, price: 0.99, daysToResolution: 30, winProb: 0.9999, feeRate: 0.9 }, { minYieldAnnual: 0.05 });
    expect(s.ok).toBe(false);
    expect(s.yieldAnnual).toBeLessThan(0.05);
  });
  it('rejects an insufficient safety margin', () => {
    const s = screenCarry({ ...good, winProb: 0.972 });
    expect(s.ok).toBe(false);
    expect(s.reasons.join(' ')).toMatch(/margin/);
    expect(screenCarry({ ...good, winProb: 0.972 }, { minMargin: 0.001 }).ok).toBe(true);
    expect(screenCarry({ ...good, winProb: 0.9 }).margin).toBeLessThan(0);
  });
  it('rejects disputed markets', () => {
    const s = screenCarry({ ...good, disputed: true });
    expect(s.ok).toBe(false);
    expect(s.reasons).toContain('resolution disputed or under review');
  });
  it('rejects sports unless allowed', () => {
    expect(screenCarry({ ...good, sports: true }).reasons).toContain('sports markets not allowed');
    expect(screenCarry({ ...good, sports: true }, { allowSports: true }).ok).toBe(true);
  });
  it('collects every reason', () => {
    const s = screenCarry({ price: 0.9, daysToResolution: 100, winProb: 0.5, disputed: true, sports: true });
    expect(s.reasons.length).toBeGreaterThanOrEqual(5);
  });
  it('rejects invalid inputs with finite outputs', () => {
    const cases: CarryCandidate[] = [
      { ...good, price: NaN },
      { ...good, price: 1 },
      { ...good, daysToResolution: 0 },
      { ...good, daysToResolution: Infinity },
      { ...good, winProb: NaN },
      { ...good, winProb: 1.1 },
      { ...good, feeRate: -1 },
      { ...good, feeRate: NaN },
    ];
    for (const c of cases) {
      const s = screenCarry(c);
      expect(s.ok).toBe(false);
      expect(s.reasons.join(' ')).toMatch(/invalid/);
      for (const v of [s.yieldNet, s.yieldAnnual, s.breakEvenProb, s.margin]) expect(Number.isFinite(v)).toBe(true);
    }
    expect(screenCarry({ ...good, price: NaN }).yieldAnnual).toBe(0);
    expect(screenCarry({ ...good, price: NaN }).breakEvenProb).toBe(1);
  });
});

describe('sizeCarry', () => {
  it('caps a first position at maxLossPct of bankroll', () => {
    const s = sizeCarry({ bankrollUsd: 10_000, maxLossPct: 0.01, drawdownBudgetPct: 0.05 });
    expect(s.stakeUsd).toBeCloseTo(100, 9);
    expect(s.reason).toBe('ok: per-position limit');
    expect(s.worstCaseLossUsd).toBeCloseTo(100, 9);
  });
  it('keeps K simultaneous wrong resolutions inside the drawdown budget', () => {
    // budget $150; the largest open stake is $100, so the new one may be $50
    const s = sizeCarry({ bankrollUsd: 10_000, maxLossPct: 0.01, drawdownBudgetPct: 0.015, openStakesUsd: [100, 40] });
    expect(s.stakeUsd).toBeCloseTo(50, 9);
    expect(s.reason).toMatch(/2 simultaneous wrong resolutions/);
    expect(s.worstCaseLossUsd).toBeCloseTo(150, 9);
  });
  it('budgets against the K − 1 largest open stakes', () => {
    const s = sizeCarry({
      bankrollUsd: 10_000,
      maxLossPct: 0.02,
      drawdownBudgetPct: 0.03,
      wrongResolutions: 3,
      openStakesUsd: [20, 120, 90, 50],
    });
    expect(s.stakeUsd).toBeCloseTo(300 - 120 - 90, 9);
  });
  it('with K = 1 only the position itself has to fit', () => {
    const s = sizeCarry({ bankrollUsd: 1000, maxLossPct: 0.5, drawdownBudgetPct: 0.1, wrongResolutions: 1, openStakesUsd: [90, 90] });
    expect(s.stakeUsd).toBeCloseTo(100, 9);
  });
  it('defaults to two wrong resolutions', () => {
    const s = sizeCarry({ bankrollUsd: 10_000, openStakesUsd: [100] });
    // defaults: 1% per position, 2% budget → 200 − 100
    expect(s.stakeUsd).toBeCloseTo(100, 9);
    expect(sizeCarry({ bankrollUsd: 10_000, openStakesUsd: [150] }).stakeUsd).toBeCloseTo(50, 9);
  });
  it('declines when the open book already breaks the budget', () => {
    const s = sizeCarry({ bankrollUsd: 10_000, drawdownBudgetPct: 0.02, openStakesUsd: [150, 120] });
    expect(s.stakeUsd).toBe(0);
    expect(s.reason).toMatch(/already exceed/);
  });
  it('declines when the budget is exactly used up', () => {
    const s = sizeCarry({ bankrollUsd: 10_000, drawdownBudgetPct: 0.02, openStakesUsd: [200] });
    expect(s.stakeUsd).toBe(0);
    expect(s.reason).toMatch(/no room: 2 simultaneous wrong resolutions/);
  });
  it('caps the total carry stake', () => {
    const s = sizeCarry({ bankrollUsd: 10_000, maxTotalPct: 0.05, openStakesUsd: [100, 100, 100, 100, 60] });
    expect(s.stakeUsd).toBeCloseTo(40, 9);
    expect(s.totalCapUsd).toBeCloseTo(500, 9);
    expect(s.reason).toBe('ok: capped by total carry stake');
    const full = sizeCarry({ bankrollUsd: 10_000, maxTotalPct: 0.05, openStakesUsd: [100, 100, 100, 100, 100] });
    expect(full.stakeUsd).toBe(0);
    expect(full.reason).toBe('no room: total carry stake');
  });
  it('caps by cash', () => {
    expect(sizeCarry({ bankrollUsd: 10_000, cashUsd: 30 }).stakeUsd).toBeCloseTo(30, 9);
    const broke = sizeCarry({ bankrollUsd: 10_000, cashUsd: 0 });
    expect(broke.stakeUsd).toBe(0);
    expect(broke.reason).toBe('no room: cash');
  });
  it('returns 0 with a reason for invalid inputs', () => {
    const bad: [Parameters<typeof sizeCarry>[0], RegExp][] = [
      [{ bankrollUsd: 0 }, /bankroll/],
      [{ bankrollUsd: NaN }, /bankroll/],
      [{ bankrollUsd: Infinity }, /bankroll/],
      [{ bankrollUsd: 1000, maxLossPct: 0 }, /maxLossPct/],
      [{ bankrollUsd: 1000, maxLossPct: 2 }, /maxLossPct/],
      [{ bankrollUsd: 1000, drawdownBudgetPct: NaN }, /drawdownBudgetPct/],
      [{ bankrollUsd: 1000, maxTotalPct: -1 }, /maxTotalPct/],
      [{ bankrollUsd: 1000, wrongResolutions: 0 }, /wrongResolutions/],
      [{ bankrollUsd: 1000, wrongResolutions: 1.5 }, /wrongResolutions/],
      [{ bankrollUsd: 1000, openStakesUsd: [10, NaN] }, /open stakes/],
      [{ bankrollUsd: 1000, openStakesUsd: [-1] }, /open stakes/],
      [{ bankrollUsd: 1000, cashUsd: NaN }, /cash/],
    ];
    for (const [input, why] of bad) {
      const s = sizeCarry(input);
      expect(s.stakeUsd).toBe(0);
      expect(s.reason).toMatch(why);
      expect(Number.isFinite(s.totalCapUsd)).toBe(true);
      expect(Number.isFinite(s.worstCaseLossUsd)).toBe(true);
    }
  });
});
