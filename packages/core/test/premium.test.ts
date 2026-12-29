import { describe, expect, it } from 'vitest';
import { DEFAULT_RISK, PriceTape, clusterBootstrap, clusterRatio, premiumEntry, premiumNet, premiumVerdict, simulateHolds, switchFrequency, type HoldTrade, type PremiumEntry, type PremiumMarket } from '../src';

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2024, 0, 1);

const market = (o: Partial<PremiumMarket> & { prices?: number[] } = {}): PremiumMarket => ({
  id: 'm',
  event: 'e',
  category: 'politics',
  startMs: T0,
  endMs: T0 + 100 * DAY,
  closedMs: T0 + 80 * DAY,
  payoutYes: 0,
  feeRate: 0.05,
  sports: false,
  volumeUsd: 9_000,
  negRisk: false,
  yesNo: true,
  // one midpoint every 12 hours
  tape: new PriceTape((o.prices ?? [0.5, 0.45, 0.42, 0.41, 0.4, 0.3, 0.2]).map((p, i) => ({ tMs: T0 + i * 12 * H, p }))),
  ...o,
});

describe('the long-dated premium rule', () => {
  it('buys NO at the first midpoint 48 hours after the open', () => {
    const e = premiumEntry(market()) as PremiumEntry;
    expect(e.tMs).toBe(T0 + 48 * H);
    expect(e.mid).toBe(0.4);
    // 0.40 − 0 − 0.05·0.4·0.6 − 1¢
    expect(premiumNet(e, 0.01)).toBeCloseTo(0.4 - 0.012 - 0.01, 12);
    expect(premiumNet({ ...e, payoutYes: 1 }, 0.01)).toBeCloseTo(-0.6 - 0.012 - 0.01, 12);
  });

  it('decides the same whatever the tape does after the entry', () => {
    const after = (tail: number[]) => premiumEntry(market({ prices: [0.5, 0.45, 0.42, 0.41, 0.4, ...tail] })) as PremiumEntry;
    const { tape: a, ...calm } = after([0.4, 0.4]);
    const { tape: b, ...wild } = after([0.99, 0.01, 0.99]);
    expect(wild).toEqual(calm);
    // variety that comes later does not make the market "traded" at the entry
    expect(premiumEntry(market({ prices: [0.4, 0.4, 0.4, 0.4, 0.4, 0.3, 0.2] }))).toBe('untraded');
  });

  it('says why a market is left out', () => {
    expect(premiumEntry(market({ negRisk: true }))).toBe('neg-risk');
    expect(typeof premiumEntry(market({ negRisk: true }), { negRisk: true })).toBe('object');
    expect(premiumEntry(market({ sports: true }))).toBe('sports');
    expect(premiumEntry(market({ yesNo: false }))).toBe('not yes/no');
    expect(premiumEntry(market({ prices: [0.5, 0.45, 0.42, 0.41, 0.95] }))).toBe('price');
    expect(premiumEntry(market({ endMs: T0 + 46 * DAY }))).toBe('horizon');
    expect(premiumEntry(market({ volumeUsd: 4_999 }))).toBe('volume');
    expect(premiumEntry(market({ closedMs: T0 + 55 * H }))).toBe('closed within 12 h');
    expect(typeof premiumEntry(market({ closedMs: T0 + 55 * H }), { closeBufferMs: 0 })).toBe('object');
    // the settlement point printed after the close is not a price anyone could trade
    expect(premiumEntry(market({ closedMs: T0 + 48 * H }), { closeBufferMs: 0 })).toBe('no entry');
  });
});

describe('ratio intervals', () => {
  it('weights by the denominator and agrees with the plain mean when it is one', () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ cluster: `c${i % 9}`, value: Math.sin(i) }));
    expect(clusterRatio(rows.map(r => ({ cluster: r.cluster, num: r.value, den: 1 })))).toEqual(clusterBootstrap(rows));
    expect(clusterRatio([{ cluster: 'a', num: 1, den: 1 }, { cluster: 'b', num: 0, den: 3 }]).mean).toBe(0.25);
  });
});

const hold = (o: Partial<HoldTrade> & { day: number; days: number }): HoldTrade => ({
  event: `e${o.day}`,
  tMs: T0 + o.day * DAY,
  closedMs: T0 + (o.day + o.days) * DAY,
  cost: 0.5,
  payout: 1,
  markAt: () => 0.5,
  ...o,
});
const limits = { ...DEFAULT_RISK, maxPositionPct: 0.05, maxOpenPositions: Infinity, maxDailyLossPct: 1 };
const run = (trades: HoldTrade[], l = limits, atCost = false) => simulateHolds(trades, T0, T0 + 365 * DAY, l, atCost);

describe('the account behind the rule', () => {
  it('books a win at resolution: 5% staked at 50¢ comes back doubled', () => {
    const r = run([hold({ day: 1, days: 30 })]);
    expect(r).toMatchObject({ fired: false, taken: 1, skipped: 0 });
    expect(r.finalEquity).toBeCloseTo(1.05, 12);
  });

  it('fires once the losses reach 15%, and never trades again', () => {
    const losers = Array.from({ length: 6 }, (_, i) => hold({ day: 1 + i, days: 30, payout: 0 }));
    const r = run([...losers, hold({ day: 60, days: 10 })]);
    expect(r.fired).toBe(true);
    expect(r.taken).toBe(6);
    // all six were sized before the first loss: the third resolution, on day 33, makes it 15%
    expect(r.firedAfterDays).toBe(33);
    expect(run(losers.slice(0, 2)).fired).toBe(false);
  });

  it('sees a loss on the mark before the market resolves, unless it is told to carry at cost', () => {
    const sinking = Array.from({ length: 5 }, (_, i) => hold({ day: 1 + i, days: 200, markAt: t => (t < T0 + 40 * DAY ? 0.5 : 0.05) }));
    expect(run(sinking).firedAfterDays).toBe(40);
    expect(run(sinking, limits, true).fired).toBe(false);
  });

  it('respects gross exposure and holds one position per event', () => {
    const many = Array.from({ length: 20 }, (_, i) => hold({ day: 1, days: 300, event: `x${i}` }));
    const r = run(many);
    expect(r.taken).toBe(8); // 40% gross at 5% each
    expect(r.skipped).toBe(12);
    expect(run([hold({ day: 1, days: 90, event: 'same' }), hold({ day: 2, days: 90, event: 'same' })]).taken).toBe(1);
  });

  it('fires more often at a larger size, and reports a share of runs', () => {
    // three in four lose
    const trades = Array.from({ length: 80 }, (_, i) => hold({ day: i * 4, days: 20, payout: i % 4 === 0 ? 1 : 0 }));
    const o = { startFromMs: T0, startToMs: T0 + 30 * DAY, runs: 60, days: 300 };
    const small = switchFrequency(trades, { ...o, size: 0.001 });
    const large = switchFrequency(trades, { ...o, size: 0.05 });
    expect(small.fired).toBe(0);
    expect(large.fired).toBe(1);
    expect(switchFrequency(trades, { ...o, size: 0.05 })).toEqual(large);
  });
});

describe('the kill criteria', () => {
  const sizes = [{ size: 0.005, fired: 0.1 }, { size: 0.01, fired: 0.3 }];
  it('needs an interval wholly above zero', () => {
    expect(premiumVerdict({ n: 900, low: 0.001, high: 0.1 }, sizes)).toMatchObject({ replicated: true, safeSize: 0.005 });
    expect(premiumVerdict({ n: 900, low: -0.001, high: 0.1 }, sizes).replicated).toBe(false);
    expect(premiumVerdict({ n: 0, low: 0, high: 0 }, sizes).replicated).toBe(false);
  });
  it('names the size the switch tolerates, or that there is none', () => {
    expect(premiumVerdict({ n: 9, low: 0.1, high: 0.2 }, sizes).text).toContain('stays under 25% at 0.5%');
    expect(premiumVerdict({ n: 9, low: 0.1, high: 0.2 }, [{ size: 0.01, fired: 0.9 }]).text).toContain('no tested size');
  });
});
