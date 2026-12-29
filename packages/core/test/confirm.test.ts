import { describe, expect, it } from 'vitest';
import {
  combineConfirmations,
  CONFIRMATIONS,
  confirmReportRows,
  confirmStats,
  confirmWeightsFrom,
  independentOutlets,
  mulberry32,
  wilson,
  type ConfirmationName,
  type ConfirmRow,
  type OutletReport,
} from '../src';

const cs = (...names: ConfirmationName[]) => names.map(name => ({ name, ...CONFIRMATIONS[name] }));

describe('combining confirmations', () => {
  it('counts everything that read the headline as its strongest voice', () => {
    const c = combineConfirmations(cs('pro supervisor', 'swarm agreement', 'System-1 direction'));
    expect(c).toMatchObject({ n: 3, outside: 0 });
    expect(c.conf).toBeCloseTo(0.6, 9); // not 1 − 0.4·0.5·0.55
  });

  it('lets evidence from outside add to it, and to other outside evidence', () => {
    const c = combineConfirmations(cs('pro supervisor', 'swarm agreement', 'historical analogs', 'price momentum'));
    expect(c).toMatchObject({ n: 4, outside: 2, which: ['pro supervisor', 'swarm agreement', 'historical analogs', 'price momentum'] });
    expect(c.conf).toBeCloseTo(1 - 0.4 * 0.5 * 0.65, 9);
  });

  it('counts outside evidence once when it was measured to go together', () => {
    const linked = (a: string, b: string) => [a, b].sort().join() === 'historical analogs,price momentum';
    expect(combineConfirmations(cs('pro supervisor', 'historical analogs', 'price momentum'), linked).conf).toBeCloseTo(1 - 0.4 * 0.5, 9);
    // a chain links its ends, whichever order they arrive in
    const chain = (a: string, b: string) => [a, b].includes('price momentum');
    expect(combineConfirmations(cs('historical analogs', 'independent outlet', 'price momentum'), chain).conf).toBeCloseTo(0.5, 9);
  });

  it('is worth nothing without any', () => {
    expect(combineConfirmations([])).toEqual({ n: 0, outside: 0, conf: 0, which: [] });
  });
});

describe('independent outlets', () => {
  const T = Date.UTC(2026, 11, 29, 12);
  const headline = { source: 'bbc', title: 'Central bank cuts its key rate by a quarter point', publishedMs: T };
  const own = 'Policymakers lower borrowing costs, citing weak growth';
  const report = (o: Partial<OutletReport> = {}): OutletReport => ({ newsId: 2n, source: 'cnbc', title: own, publishedMs: T - 60_000, expectedDelta: 0.05, ...o });
  const found = (...rs: OutletReport[]) => independentOutlets(headline, rs, 1, T + 10 * 60_000);

  it('counts another outlet that says the same in its own words, once', () => {
    expect(found(report(), report({ newsId: 3n, title: 'Rate reduction announced after two-day meeting' }))).toEqual(['cnbc']);
  });

  it('does not count a syndicated copy, the same outlet or the opposite direction', () => {
    expect(found(report({ title: 'Central bank cuts key rate by a quarter point' }))).toEqual([]);
    expect(found(report({ source: 'bbc' }))).toEqual([]);
    expect(found(report({ expectedDelta: -0.05 }))).toEqual([]);
    // the reflex read the item as up, the swarm as down
    expect(found(report(), report({ expectedDelta: -0.02 }))).toEqual([]);
  });

  it('looks back six hours and never into the future', () => {
    const H = 3_600_000;
    expect(found(report({ publishedMs: T - 6 * H }))).toEqual(['cnbc']);
    expect(found(report({ publishedMs: T - 6 * H - 1 }))).toEqual([]);
    expect(found(report({ publishedMs: T + H }))).toEqual([]);
  });
});

const row = (market: string, confirmations: ConfirmationName[], hit: boolean): ConfirmRow => ({ market, confirmations, predictedDir: 1, realizedDir: hit ? 1 : -1 });
const stat = (rows: ConfirmRow[], name: ConfirmationName) => confirmStats(rows).find(s => s.name === name)!;

describe('measured confirmations', () => {
  it('takes one observation per market', () => {
    // 30 decisions on one market that went right, one each on two that went wrong
    const rows = [...Array.from({ length: 30 }, () => row('a', ['price momentum'], true)), row('b', ['price momentum'], false), row('c', ['price momentum'], false)];
    const s = stat(rows, 'price momentum');
    expect(s).toMatchObject({ observations: 32, markets: 3 });
    expect(s.hitRate).toBeCloseTo(1 / 3, 9);
    expect(s.low).toBeCloseTo(wilson(1 / 3, 3).low, 9);
    expect(s.high).toBeCloseTo(wilson(1 / 3, 3).high, 9);
  });

  it('proves nobody right when the price went nowhere', () => {
    expect(stat([{ market: 'a', confirmations: ['price momentum'], predictedDir: 1, realizedDir: 0 }], 'price momentum').hitRate).toBe(0);
  });

  it('keeps the constant below 50 markets and at a lower bound of one half', () => {
    const always = (n: number) => confirmStats(Array.from({ length: n }, (_, i) => row(`m${i}`, ['price momentum'], true)));
    expect(confirmWeightsFrom(always(49)).conf('price momentum')).toBe(0.35);
    expect(always(49).find(s => s.name === 'price momentum')!.inUse).toBe(false);
    const fifty = always(50);
    expect(confirmWeightsFrom(fifty).conf('price momentum')).toBeCloseTo(wilson(1, 50).low, 9);
    const stored = { name: 'price momentum', markets: 400, inUse: true, pairs: {} };
    expect(confirmWeightsFrom([{ ...stored, low: 0.5 }]).conf('price momentum')).toBe(0.35);
    expect(confirmWeightsFrom([{ ...stored, low: 0.51 }]).conf('price momentum')).toBe(0.51);
    expect(confirmWeightsFrom([{ ...stored, low: 0.9, inUse: false }]).conf('price momentum')).toBe(0.35);
  });

  it('finds confirmations that go together, and not ones that merely agree with the outcome', () => {
    const rng = mulberry32(5);
    const rows: ConfirmRow[] = [];
    for (let i = 0; i < 600; i++) {
      const hit = rng() < 0.6;
      const fires = () => rng() < (hit ? 0.8 : 0.2);
      const names: ConfirmationName[] = [];
      // outlet and primary source are the same event; analogs and momentum are informative on their own
      if (fires()) names.push('independent outlet', 'primary source');
      if (fires()) names.push('historical analogs');
      if (fires()) names.push('price momentum');
      rows.push(row(`m${i}`, names, hit));
    }
    const stats = confirmStats(rows);
    const w = confirmWeightsFrom(stats);
    expect(stats.find(s => s.name === 'independent outlet')!.pairs['primary source']).toBeCloseTo(1, 9);
    expect(w.correlated('primary source', 'independent outlet')).toBe(true);
    expect(Math.abs(stats.find(s => s.name === 'historical analogs')!.pairs['price momentum'])).toBeLessThan(0.15);
    expect(w.correlated('historical analogs', 'price momentum')).toBe(false);
    const shown = confirmReportRows(stats);
    expect(shown.map(r => r.name)).toEqual(['historical analogs', 'price momentum', 'independent outlet', 'primary source']);
    expect(shown[2]).toMatchObject({ origin: 'outside', constant: 0.5, inUse: true, sameAs: ['primary source'] });
  });

  it('computes phi by hand', () => {
    // hits: A 1100, B 1010 → cov 0; misses: A 1100, B 1100 → full. Pooled: 1 / 2.
    const m = (h: boolean, a: string, b: string) => Array.from({ length: 4 }, (_, i) => row(`${h}${i}`, [...(a[i] === '1' ? (['historical analogs'] as const) : []), ...(b[i] === '1' ? (['price momentum'] as const) : [])], h));
    const s = stat([...m(true, '1100', '1010'), ...m(false, '1100', '1100')], 'historical analogs');
    expect(s.pairs).toEqual({ 'price momentum': 0.5 });
    // exactly 0.5 is still independent
    expect(confirmWeightsFrom([s]).correlated('historical analogs', 'price momentum')).toBe(false);
  });
});
