import { describe, expect, it } from 'vitest';
import { assignSource, compareSources, evidenceTable, evidenceVerdict, isSpeculation, mulberry32, type EvidenceObs, type SourceExperiment } from '../src';

const DAY = 86_400_000;
const x: SourceExperiment = { id: 't', sources: ['g', 'p'], fromMs: 0, toMs: 60 * DAY };
const obs = (i: number, o: Partial<EvidenceObs> = {}): EvidenceObs => {
  const market = `0x${i}`;
  return { source: assignSource(x.id, market, x.sources), market, event: `e${i}`, atMs: i, prob: 0.5, priceBefore: 0.5, costUsd: 0.1, y: i % 2, resolvedMs: DAY + i, ...o };
};
/** Questions where each source's error is `err[source]`, with noise. */
const world = (n: number, err: Record<string, number>, from = 0) => {
  const rng = mulberry32(5);
  return Array.from({ length: n }, (_, k) => {
    const r = obs(from + k);
    const e = Math.min(0.95, Math.max(0.02, err[r.source] + 0.2 * (rng() - 0.5)));
    return { ...r, prob: r.y ? 1 - e : e };
  });
};

describe('isSpeculation', () => {
  it('is text that says what might happen and nothing that did', () => {
    for (const t of ['Analysts expect the Fed could cut rates in March', 'Will the governor run?', 'Sources say a deal is likely', 'Company reportedly in talks over merger']) expect(isSpeculation(t), t).toBe(true);
    for (const t of ['Governor signed the bill, which could face a challenge', 'Fed cut rates by 25 bps; analysts expect more', 'Court hearing is on 14 January', 'Turnout at 61 percent with all precincts in']) expect(isSpeculation(t), t).toBe(false);
    // the headline decides; the summary can only rescue
    expect(isSpeculation('Poland extends fuel price shield', 'Analysts say it could curb rate pressure')).toBe(false);
    expect(isSpeculation('Could the cabinet fall?', 'Two ministers resigned on Monday')).toBe(false);
  });
});

it('gives a market the same tool every time and splits markets about evenly', () => {
  const got = Array.from({ length: 2000 }, (_, i) => assignSource('a', `0x${i.toString(16)}`, ['g', 'p']));
  expect(got).toEqual(Array.from({ length: 2000 }, (_, i) => assignSource('a', `0x${i.toString(16)}`, ['g', 'p'])));
  const share = got.filter(s => s === 'g').length / 2000;
  expect(share).toBeGreaterThan(0.46);
  expect(share).toBeLessThan(0.54);
  // a new experiment draws again
  expect(got.filter((s, i) => s !== assignSource('b', `0x${i.toString(16)}`, ['g', 'p'])).length).toBeGreaterThan(800);
});

describe('evidenceTable', () => {
  it('counts an event once however many markets and forecasts it had', () => {
    const [row] = evidenceTable([
      // one event, two markets, one of them forecast three times: (0.04 + 0.64) / 2
      ...[0, 1, 2].map(k => obs(1, { source: 'g', event: 'E', atMs: k, prob: 0.8, y: 1 })),
      obs(2, { source: 'g', event: 'E', prob: 0.8, y: 0 }),
      obs(3, { source: 'g', event: 'F', prob: 1, y: 1 }),
      obs(4, { source: 'g', event: 'G', y: undefined }),
    ]);
    expect(row).toMatchObject({ source: 'g', questions: 4, resolvedEvents: 2 });
    expect(row.brier).toBeCloseTo((0.34 + 0) / 2, 10);
    expect(row.vsPrice).toBeCloseTo(0.17 - 0.25, 10);
    expect(row.costPerQuestion).toBeCloseTo(0.6 / 4, 10);
  });
});

describe('evidenceVerdict', () => {
  const rules = { minEvents: 40, graceDays: 30 };
  it('collects until both sources have enough, and gives up after the deadline', () => {
    const few = world(50, { g: 0.2, p: 0.4 });
    expect(evidenceVerdict(few, x, 61 * DAY, rules)).toMatch(/^collecting/);
    expect(evidenceVerdict(few, x, 91 * DAY, rules)).toMatch(/^failed: too few/);
  });
  it('recommends the better tool only when the interval excludes zero', () => {
    expect(evidenceVerdict(world(200, { g: 0.2, p: 0.45 }), x, 61 * DAY, rules)).toMatch(/^passed: use g /);
    expect(evidenceVerdict(world(200, { g: 0.45, p: 0.2 }), x, 61 * DAY, rules)).toMatch(/^passed: use p /);
    expect(evidenceVerdict(world(200, { g: 0.3, p: 0.3 }), x, 61 * DAY, rules)).toMatch(/^failed: no significant.*Keep the default$/);
  });
  it('is final: what resolves later cannot change it', () => {
    const early = world(200, { g: 0.3, p: 0.3 });
    const late = world(300, { g: 0.05, p: 0.6 }, 1000).map(r => ({ ...r, resolvedMs: 80 * DAY }));
    expect(evidenceVerdict([...early, ...late], x, 90 * DAY, rules)).toBe(evidenceVerdict(early, x, 61 * DAY, rules));
  });
  it('ignores forecasts the coin did not place', () => {
    const rows = world(200, { g: 0.2, p: 0.45 });
    expect(evidenceVerdict(rows.map(r => ({ ...r, source: r.source === 'g' ? 'p' : 'g' })), x, 1, rules)).toBe('collecting: resolved events g 0, p 0; 40 each needed');
    expect(evidenceVerdict(rows.map(r => ({ ...r, atMs: 61 * DAY })), x, 1, rules)).toMatch(/^collecting: resolved events g 0, p 0/);
  });
  it('does not mistake many markets of a few events for many observations', () => {
    const rows = world(200, { g: 0.2, p: 0.45 });
    expect(compareSources(rows.map((r, i) => ({ ...r, event: `big${i % 6}` })), 'g', 'p').events).toEqual([6, 6]);
  });
});
