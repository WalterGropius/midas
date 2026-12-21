import { describe, expect, it } from 'vitest';
import { DEFAULT_RISK, DEFAULT_STRATEGY_CAPS, RISK_PRESETS, preTradeReasons, strategyRoom } from '../src';

const caps = [
  { strategy: 'arb', maxPct: 0.1 },
  { strategy: 'value', maxPct: 0.2 },
];

describe('strategyRoom', () => {
  it('is what the cap leaves after open capital', () => {
    expect(strategyRoom({ caps, bankrollUsd: 1000, openByStrategy: { arb: 40, value: 500 }, strategy: 'arb' })).toBeCloseTo(60, 9);
    expect(strategyRoom({ caps, bankrollUsd: 1000, openByStrategy: {}, strategy: 'arb' })).toBeCloseTo(100, 9);
  });

  it('is zero at and past the boundary, never negative', () => {
    expect(strategyRoom({ caps, bankrollUsd: 1000, openByStrategy: { arb: 100 }, strategy: 'arb' })).toBe(0);
    expect(strategyRoom({ caps, bankrollUsd: 1000, openByStrategy: { arb: 250 }, strategy: 'arb' })).toBe(0);
    expect(strategyRoom({ caps, bankrollUsd: 1000, openByStrategy: { arb: 99.5 }, strategy: 'arb' })).toBeCloseTo(0.5, 9);
    expect(strategyRoom({ caps: [{ strategy: 'arb', maxPct: 0 }], bankrollUsd: 1000, openByStrategy: {}, strategy: 'arb' })).toBe(0);
  });

  it('does not bind without a cap', () => {
    expect(strategyRoom({ caps: undefined, bankrollUsd: 1000, openByStrategy: { arb: 900 }, strategy: 'arb' })).toBe(Infinity);
    expect(strategyRoom({ caps: [], bankrollUsd: 1000, openByStrategy: { arb: 900 }, strategy: 'arb' })).toBe(Infinity);
    expect(strategyRoom({ caps, bankrollUsd: 1000, openByStrategy: {}, strategy: 'carry' })).toBe(Infinity);
  });

  it('takes the tightest of duplicate caps', () => {
    expect(strategyRoom({ caps: [...caps, { strategy: 'arb', maxPct: 0.02 }], bankrollUsd: 1000, openByStrategy: {}, strategy: 'arb' })).toBeCloseTo(20, 9);
  });

  it('fails closed on anything it cannot evaluate', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(strategyRoom({ caps, bankrollUsd: bad, openByStrategy: {}, strategy: 'arb' })).toBe(0);
      expect(strategyRoom({ caps, bankrollUsd: 1000, openByStrategy: { arb: bad }, strategy: 'arb' })).toBe(0);
      expect(strategyRoom({ caps: [{ strategy: 'arb', maxPct: bad }], bankrollUsd: 1000, openByStrategy: {}, strategy: 'arb' })).toBe(0);
    }
  });
});

describe('pre-trade budget gate', () => {
  const acct = { equityUsd: 1000, cashUsd: 1000, peakEquityUsd: 1000, dayStartEquityUsd: 1000, exposureUsd: 0, openPositions: 0, exposureInMarketUsd: 0 };
  const chk = { marketActive: true, priceAgeSec: 0, spread: 0.01, haltAll: false, sessionRunning: true, isNewPosition: true };

  it('refuses the strategy at its cap and no other', () => {
    const openByStrategy = { arb: 100 };
    const risk = { ...DEFAULT_RISK, strategyCaps: caps };
    expect(preTradeReasons(acct, risk, { ...chk, budget: { strategy: 'arb', openByStrategy } })).toEqual([expect.stringContaining('strategy budget: arb')]);
    expect(preTradeReasons(acct, risk, { ...chk, budget: { strategy: 'value', openByStrategy } })).toEqual([]);
    expect(preTradeReasons(acct, { ...risk, strategyCaps: undefined }, { ...chk, budget: { strategy: 'arb', openByStrategy } })).toEqual([]);
  });

  it('ships defaults that keep any one strategy under the default gross limit', () => {
    expect(DEFAULT_STRATEGY_CAPS.map(c => c.strategy).sort()).toEqual(['arb', 'carry', 'reaction', 'value']);
    for (const c of DEFAULT_STRATEGY_CAPS) expect(c.maxPct).toBeLessThan(DEFAULT_RISK.maxGrossExposurePct);
    for (const p of Object.values(RISK_PRESETS)) expect(p.strategyCaps).toEqual(DEFAULT_STRATEGY_CAPS);
  });
});
