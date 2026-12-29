import { describe, expect, it } from 'vitest';
import { RESTING_RULES, restingConditions, restingGate, type PolicyResult, type ReconcileDayRow, type RestingInput } from '../src';

const TODAY = 20_800;
const day = (ago: number, o: Partial<ReconcileDayRow> = {}): ReconcileDayRow => ({ utcDay: TODAY - ago, checks: 100, mismatches: 0, venueFills: 5, ...o });
const days = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => day(from - i));
const policy = (o: Partial<PolicyResult> = {}): PolicyResult => ({
  policy: 'pull-a', verdict: 'edge', marketDays: 300, markets: 30, events: 25, days: 30, rewardUsd: 60, fillPnlUsd: -20, inventoryMarkUsd: 0, netUsd: 40, netPerMarketDay: 0.13, low: 0.02, high: 0.25, ...o,
});
const good: RestingInput = { readiness: { ready: true, reasons: [] }, reconcile: days(14, 1), shadow: [policy()], utcDay: TODAY };

const unmet = (o: Partial<RestingInput>) => restingConditions({ ...good, ...o }).filter(c => !c.met).map(c => c.id);

describe('conditions for live resting orders', () => {
  it('opens only when all three hold', () => {
    expect(restingGate(good)).toEqual([]);
    expect(unmet({ readiness: { ready: false, reasons: ['12/300 resolved markets'] } })).toEqual(['readiness']);
    expect(unmet({ reconcile: days(13, 1) })).toEqual(['reconcile']);
    expect(unmet({ shadow: [policy({ verdict: 'no edge shown', low: -0.01 })] })).toEqual(['shadow']);
  });

  it('asks more of the best of many policies than of the only one', () => {
    const losers = Array.from({ length: 9 }, (_, i) => policy({ policy: `other-${i}`, verdict: 'no edge shown', netPerMarketDay: 0, low: -0.1, high: 0.1 }));
    const barely = policy({ low: 0.015, high: 0.245 });
    expect(unmet({ shadow: [barely] })).toEqual([]);
    expect(unmet({ shadow: [barely, ...losers] })).toEqual(['shadow']);
    expect(unmet({ shadow: [policy({ low: 0.08 }), ...losers] })).toEqual([]);
  });

  it('refuses when nothing is known', () => {
    expect(unmet({ readiness: undefined, reconcile: [], shadow: [] })).toEqual(['readiness', 'reconcile', 'shadow']);
    expect(unmet({ shadow: [policy({ verdict: 'insufficient data', netPerMarketDay: undefined, low: undefined, high: undefined })] })).toEqual(['shadow']);
  });

  it('starts the clock again after a mismatch, in whatever session it was', () => {
    const early = [...days(20, 1), day(15, { mismatches: 1 })];
    expect(unmet({ reconcile: early })).toEqual([]);
    expect(unmet({ reconcile: [...days(20, 1), day(14, { mismatches: 1 })] })).toEqual(['reconcile']);
    expect(unmet({ reconcile: [...days(20, 1), day(0, { mismatches: 1 })] })).toEqual(['reconcile']);
    // a count that cannot be read is not a clean day
    expect(unmet({ reconcile: [...days(14, 1), day(5, { mismatches: NaN })] })).toEqual(['reconcile']);
  });

  it('counts days, not rows, and only days on which something was compared', () => {
    expect(unmet({ reconcile: [...days(8, 1), ...days(8, 1)] })).toEqual(['reconcile']);
    expect(unmet({ reconcile: [...days(13, 1), day(14, { checks: 0 })] })).toEqual(['reconcile']);
  });

  it('needs enough fills, and a record that is still being kept', () => {
    expect(unmet({ reconcile: days(14, 1).map(d => ({ ...d, venueFills: 4 })) })).toEqual(['reconcile']);
    const idle = RESTING_RULES.maxIdleDays;
    expect(unmet({ reconcile: days(13 + idle, idle) })).toEqual([]);
    expect(unmet({ reconcile: days(14 + idle, idle + 1) })).toEqual(['reconcile']);
  });

  it('says how far each condition has come', () => {
    const [, reconcile, shadow] = restingConditions({ ...good, reconcile: [...days(3, 1), day(4, { mismatches: 2 })] });
    expect(reconcile.state).toMatch(/3\/14 clean days, 15\/60 venue fills, 300 comparisons; last mismatch 2026-/);
    expect(shadow.state).toMatch(/pull-a: edge, 300 market-days, 25 events, 30 days, \$0\.13 per market-day \[0\.02, 0\.25\] \(hypothetical\)/);
  });
});
