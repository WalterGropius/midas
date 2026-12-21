import { describe, expect, it } from 'vitest';
import { randomWalkForecast } from '../src/forecast-local';
import { bandCovers, bandLoss, bandRecord, compareBands, type ScoredBand } from '../src/pathscore';
import { logit, sigmoid } from '../src/prob';
import { mulberry32 } from '../src/rng';

const gauss = (rng: () => number) => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());

/** A log-odds random walk forecast by the baseline, then by a model that gets the width wrong by `scale`. */
function cases(scale: number, opts: { markets?: number; perMarket?: number; seed?: number; shift?: number } = {}): ScoredBand[] {
  const { markets = 20, perMarket = 40, seed = 3, shift = 0 } = opts;
  const rng = mulberry32(seed);
  const rows: ScoredBand[] = [];
  for (let m = 0; m < markets; m++) {
    const sigma = 0.02 + 0.06 * rng();
    let x = logit(0.2 + 0.6 * rng());
    const closes = Array.from({ length: 200 }, () => sigmoid((x += sigma * gauss(rng))));
    for (let i = 0; i < perMarket; i++) {
      const f = randomWalkForecast(closes, 6);
      const last = closes[closes.length - 1];
      for (let h = 0; h < 6; h++) closes.push(sigmoid((x += sigma * gauss(rng))));
      const base = { market: `m${m}`, madeAtMin: 1440 * (i % 10) + i, horizonMin: 30, realized: closes[closes.length - 1] };
      rows.push({ ...base, model: 'rw', q10: f.q10[5], q50: last, q90: f.q90[5] });
      const widen = (q: number) => sigmoid(logit(last) + shift + scale * (logit(q) - logit(last)));
      rows.push({ ...base, model: 'net', q10: widen(f.q10[5]), q50: widen(last), q90: widen(f.q90[5]) });
    }
  }
  return rows;
}

describe('bandLoss', () => {
  const b = { q10: 0.4, q50: 0.5, q90: 0.6 };
  it('is the mean pinball loss of the three quantiles', () => {
    // at the median only the outer quantiles pay: 0.1·0.1 each
    expect(bandLoss(b, 0.5)).toBeCloseTo(0.02 / 3, 12);
    expect(bandLoss(b, 0.7)).toBeCloseTo((0.1 * 0.3 + 0.5 * 0.2 + 0.9 * 0.1) / 3, 12);
  });
  it('charges a needlessly wide band and a missed one', () => {
    expect(bandLoss({ q10: 0.1, q50: 0.5, q90: 0.9 }, 0.5)).toBeGreaterThan(bandLoss(b, 0.5));
    expect(bandLoss({ q10: 0.49, q50: 0.5, q90: 0.51 }, 0.7)).toBeGreaterThan(bandLoss(b, 0.7));
  });
  it('counts the edges as covered', () => {
    expect([0.4, 0.6, 0.39, 0.61].map(y => bandCovers(b, y))).toEqual([true, true, false, false]);
  });
});

describe('on synthetic random walks', () => {
  it('the naive band covers about 80%, a halved one far less', () => {
    const [rw] = bandRecord(cases(0.5), 'rw');
    const [net] = bandRecord(cases(0.5), 'net');
    expect(rw).toMatchObject({ horizonMin: 30, n: 800, markets: 20 });
    expect(rw.coverage).toBeGreaterThan(0.74);
    expect(rw.coverage).toBeLessThan(0.86);
    expect(net.coverage).toBeLessThan(0.6);
    expect(net.loss).toBeGreaterThan(rw.loss);
  });

  it('a model with the wrong width or a made-up drift does not win', () => {
    for (const rows of [cases(0.4), cases(2.5), cases(1, { shift: 0.2 })]) {
      const c = compareBands(rows, 'net', 'rw');
      expect(c.diff).toBeGreaterThan(0);
      expect(c.beats).toBe(false);
    }
  });

  it('a model equal to the baseline does not win either', () => {
    const c = compareBands(cases(1), 'net', 'rw');
    expect(c.diff).toBeCloseTo(0, 12);
    expect(c.beats).toBe(false);
  });

  it('a model that knows more wins, once there is enough of a record', () => {
    // knows a third of the coming move
    const better = (rows: ScoredBand[]) =>
      rows.map(r => {
        if (r.model !== 'net') return r;
        const s = 0.33 * (r.realized - r.q50);
        return { ...r, q10: r.q10 + s, q50: r.q50 + s, q90: r.q90 + s };
      });
    const c = compareBands(better(cases(1)), 'net', 'rw');
    expect(c).toMatchObject({ n: 800, markets: 20, days: 10, beats: true });
    expect(c.high).toBeLessThan(0);
    expect(compareBands(better(cases(1, { markets: 4 })), 'net', 'rw').beats).toBe(false);
    expect(compareBands(better(cases(1, { perMarket: 5 })), 'net', 'rw').beats).toBe(false);
  });

  it('compares only forecasts both of them made', () => {
    const rows = cases(1, { markets: 2, perMarket: 3 }).filter((r, i) => !(r.model === 'rw' && i < 4));
    expect(compareBands(rows, 'net', 'rw').n).toBe(4);
    expect(compareBands([], 'net', 'rw')).toMatchObject({ n: 0, beats: false });
  });
});
