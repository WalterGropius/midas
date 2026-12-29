import { describe, expect, it } from 'vitest';
import { askFor, decisionFunnel, gateAttribution, gateVerdict, hypotheticalReturn, mulberry32, planExit, type GateDecision } from '../src';

const MIN = 60_000;

describe('the return of a trade nobody made', () => {
  it('pays the taker fee on both sides of a round trip', () => {
    const r = hypotheticalReturn({ side: 'YES', entryAsk: 0.5, exitPrice: 0.6, feeRate: 0.05 });
    // 0.05 × 0.25 in, 0.05 × 0.24 out
    expect(r.feePerShare).toBeCloseTo(0.0125 + 0.012, 12);
    expect(r.returnPerUsd).toBeCloseTo((0.6 - 0.012 - 0.5125) / 0.5125, 12);
  });

  it('pays none at resolution, and never loses more than the stake', () => {
    expect(hypotheticalReturn({ side: 'YES', entryAsk: 0.5, feeRate: 0.05, resolvedValue: 1 })).toMatchObject({ exitPrice: 1, feePerShare: 0.0125 });
    expect(hypotheticalReturn({ side: 'YES', entryAsk: 0.5, feeRate: 0.05, resolvedValue: 0 }).returnPerUsd).toBeCloseTo(-1, 12);
    // resolved NO: the NO buyer is paid
    expect(hypotheticalReturn({ side: 'NO', entryAsk: 0.4, feeRate: 0, resolvedValue: 0 }).returnPerUsd).toBeCloseTo(1.5, 12);
    expect(hypotheticalReturn({ side: 'NO', entryAsk: 0.4, feeRate: 0, resolvedValue: 1 }).returnPerUsd).toBeCloseTo(-1, 12);
  });

  it('buys NO at the YES bid, and nothing from an empty side', () => {
    expect(askFor('YES', 0.42, 0.45)).toBe(0.45);
    expect(askFor('NO', 0.42, 0.45)).toBeCloseTo(0.58, 12);
    expect(askFor('NO', 0, 0.45)).toBeUndefined();
    expect(askFor('YES', 0.42, 0)).toBeUndefined();
  });
});

describe('following a plan', () => {
  const path = (...closes: number[]) => closes.map((close, i) => ({ tsMs: i * MIN, close }));
  const plan = { side: 'YES' as const, targetPrice: 0.6, stopPrice: 0.4, halfSpread: 0.01, fromMs: 0, deadlineMs: 5 * MIN };

  it('leaves when the bid, not the mid, reaches the target or the stop', () => {
    expect(planExit({ ...plan, bars: path(0.5, 0.605, 0.62, 0.3) })).toMatchObject({ exited: true, atMs: 2 * MIN, bid: 0.61 });
    // stopped before it ever got to the target, and at the price that was there, not at the stop
    expect(planExit({ ...plan, bars: path(0.5, 0.35, 0.7) })).toMatchObject({ exited: true, atMs: MIN, bid: 0.35 - 0.01 });
  });

  it('reads the path upside down for NO', () => {
    const r = planExit({ ...plan, side: 'NO', bars: path(0.5, 0.7, 0.3) });
    // YES at 70¢ is NO at 30¢: under the stop
    expect(r).toMatchObject({ exited: true, atMs: MIN });
    expect((r as { bid: number }).bid).toBeCloseTo(0.29, 12);
  });

  it('sells at the time stop, and ignores prices from before the decision', () => {
    expect(planExit({ ...plan, bars: path(0.5, 0.5, 0.51, 0.5, 0.5, 0.52, 0.9) })).toMatchObject({ exited: true, atMs: 5 * MIN, bid: 0.51 });
    expect(planExit({ ...plan, fromMs: 2 * MIN, bars: path(0.9, 0.9, 0.5) })).toEqual({ exited: false, gap: false, lastMs: 2 * MIN });
  });

  it('does not guess across a hole', () => {
    const bars = [{ tsMs: 0, close: 0.5 }, { tsMs: 40 * MIN, close: 0.7 }];
    expect(planExit({ ...plan, deadlineMs: 30 * MIN, bars })).toEqual({ exited: false, gap: true, lastMs: 0 });
  });
});

const decision = (ref: string, conditionId: string, codes: string[], o: Partial<GateDecision> = {}): GateDecision => ({
  ref, conditionId, codes, strategy: 'reaction', verdict: codes.length ? 'rejected' : 'approved', status: codes.length ? 'skip' : 'approved', attempt: 0, createdAt: { microsSinceUnixEpoch: 1_000_000n }, ...o,
});
const score = (decisionRef: string, returnPerUsd: number) => ({ decisionRef, returnPerUsd });
const own = () => undefined;

describe('what a gate refused', () => {
  it('counts refusals one gate alone made, and a market once', () => {
    const ds = [decision('a', '0x1', ['news_stale']), decision('b', '0x1', ['news_stale']), decision('c', '0x2', ['news_stale']), decision('d', '0x3', ['news_stale', 'spread_wide']), decision('e', '0x4', [])];
    const rows = gateAttribution(ds, [score('a', 0.1), score('b', 0.3), score('c', -0.4), score('d', 9), score('e', 0.05)], own);
    expect(rows.map(r => [r.code, r.markets])).toEqual([['approved', 1], ['news_stale', 2]]);
    expect(rows[1].mean).toBeCloseTo((0.2 - 0.4) / 2, 12);
    expect(rows[0].verdict).toBeUndefined();
  });

  it('counts a signal that was looked at five times once, at the first look', () => {
    const look = (i: number, codes: string[], o = {}) => decision(i ? `dec:s1:1:w${i}` : 'dec:s1:1', '0x1', codes, { attempt: i, ...o });
    const ds = [look(2, ['news_stale']), look(1, ['spread_wide']), look(0, ['spread_wide'])];
    const scores = [score('dec:s1:1', 0.1), score('dec:s1:1:w1', 0.5), score('dec:s1:1:w2', 0.9)];
    expect(gateAttribution(ds, scores, own).map(r => [r.code, r.mean])).toEqual([['spread_wide', 0.1]]);
    // taken in the end: the gate delayed the trade, it did not refuse it
    const taken = [look(0, ['spread_wide']), look(1, [])];
    expect(gateAttribution(taken, scores, own).map(r => [r.code, r.mean])).toEqual([['approved', 0.5]]);
    expect(decisionFunnel(taken)).toMatchObject([{ approved: 1, skip: 0 }]);
  });

  it('treats markets of one event as one piece of evidence', () => {
    const ds = Array.from({ length: 120 }, (_, i) => decision(`d${i}`, `0x${i}`, ['longshot']));
    const scores = ds.map(d => score(d.ref, 0.2));
    const alone = gateAttribution(ds, scores, own)[0];
    expect(alone).toMatchObject({ markets: 120, events: 120, verdict: 'may be reconsidered (paper first)' });
    expect(gateAttribution(ds, scores, () => 'one-event')[0]).toMatchObject({ markets: 120, events: 1, verdict: 'not enough evidence' });
  });

  it('finds nothing in noise, and says keep when the refused trades lose', () => {
    const rng = mulberry32(3);
    const ds = Array.from({ length: 300 }, (_, i) => decision(`d${i}`, `0x${i}`, [i < 150 ? 'below_hurdle' : 'price_band']));
    const rows = gateAttribution(ds, ds.map((d, i) => score(d.ref, rng() - (i < 150 ? 0.5 : 0.8))), own);
    const noise = rows.find(r => r.code === 'below_hurdle')!;
    expect(noise.low).toBeLessThan(0);
    expect(noise.high).toBeGreaterThan(0);
    expect(noise.verdict).toBe('not enough evidence');
    expect(rows.find(r => r.code === 'price_band')!.verdict).toBe('keep: saves money');
  });

  it('judges a changed gate only on what came after the change, and a halt not at all', () => {
    const ds = [decision('old', '0x1', ['longshot']), decision('new', '0x2', ['longshot'], { createdAt: { microsSinceUnixEpoch: 9_000_000n } }), decision('h', '0x3', ['halt'])];
    const rows = gateAttribution(ds, [score('old', 1), score('new', -1), score('h', 1)], own, { longshot: 5_000 });
    expect(rows.map(r => [r.code, r.markets, r.mean])).toEqual([['longshot', 1, -1]]);
  });

  it('needs a hundred markets, twenty events and an interval clear of zero', () => {
    const good = { markets: 100, events: 20, low: 0.01, high: 0.2 };
    expect(gateVerdict(good)).toBe('may be reconsidered (paper first)');
    for (const bad of [{ markets: 99 }, { events: 19 }, { low: 0 }]) expect(gateVerdict({ ...good, ...bad })).toBe('not enough evidence');
    expect(gateVerdict({ ...good, low: -0.2, high: -0.01 })).toBe('keep: saves money');
  });
});

it('puts every case into one column of the funnel', () => {
  const ds = [decision('a', '1', ['longshot']), decision('b', '2', ['spread_wide'], { status: 'wait' }), decision('c', '3', ['no_book'], { status: 'blocked', strategy: 'value' }), decision('d', '4', [], { status: '' }), decision('e', '5', ['x'], { status: '', codes: [] , verdict: 'rejected' })];
  expect(decisionFunnel(ds)).toEqual([
    { strategy: 'reaction', approved: 1, skip: 1, wait: 1, blocked: 0, uncoded: 1 },
    { strategy: 'value', approved: 0, skip: 0, wait: 0, blocked: 1, uncoded: 0 },
  ]);
});
