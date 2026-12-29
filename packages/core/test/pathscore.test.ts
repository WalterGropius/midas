import { describe, expect, it } from 'vitest';
import { ADAPTIVE_RULE, adaptScale, randomWalkForecast, scaledWalk } from '../src/forecast-local';
import { acceptBand, bandCovers, bandLoss, bandRecord, compareBands, type ScoredBand } from '../src/pathscore';
import { OPTIONS_IMPLIED, scoredBands } from '../src';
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

describe('the recalibrated walk', () => {
  it('scales the half-width in log-odds, per horizon, and leaves the median', () => {
    const walk = randomWalkForecast([0.3, 0.31, 0.3, 0.32, 0.3], 24);
    const f = scaledWalk(walk, 5, [{ horizonMin: 120, scale: 1.5 }, { horizonMin: 30, scale: 0.5 }]);
    const ratio = (i: number) => (logit(f.q90[i]) - logit(f.q10[i])) / (logit(walk.q90[i]) - logit(walk.q10[i]));
    // 5 and 30 min take the 30-minute scale, 75 min sits halfway, 120 min has its own
    expect([0, 5, 14, 23].map(ratio).map(x => +x.toFixed(6))).toEqual([0.5, 0.5, 1, 1.5]);
    expect(f.point).toEqual(walk.point);
    expect(scaledWalk(walk, 5, []).q10[23]).toBeCloseTo(walk.q10[23], 12);
  });

  it('finds the width that misses one time in five, from either side', () => {
    const rng = mulberry32(5);
    for (const start of [0.2, 3]) {
      let k = start;
      let missed = 0;
      for (let i = 0; i < 20_000; i++) {
        const miss = Math.abs(gauss(rng)) > k * 2; // right at k = 1.2816 / 2
        k = adaptScale(k, miss);
        if (i >= 5000) missed += miss ? 1 : 0;
      }
      expect(missed / 15_000).toBeCloseTo(0.2, 2);
      expect(k).toBeGreaterThan(0.5);
      expect(k).toBeLessThan(0.8);
    }
    expect(adaptScale(ADAPTIVE_RULE.max, true)).toBe(ADAPTIVE_RULE.max);
    expect(adaptScale(ADAPTIVE_RULE.min, false)).toBe(ADAPTIVE_RULE.min);
  });
});

describe('accepting a recalibrated band for the gate', () => {
  const raw = { q10: 0.4, q50: 0.5, q90: 0.6 };
  const mine = { q10: 0.45, q50: 0.5, q90: 0.55 };
  /** 20 events, 10 days; `outcome(i)` is what the price did in case i of 1,000 per horizon */
  const record = (outcome: (i: number, horizonMin: number) => number, o: { events?: number; mine?: typeof mine } = {}): ScoredBand[] =>
    [30, 120].flatMap(horizonMin =>
      Array.from({ length: 1000 }, (_, i) => {
        const at = { market: `m${i % 40}`, event: `e${i % (o.events ?? 20)}`, last: 0.5, madeAtMin: 1440 * (i % 10) + i, horizonMin, realized: outcome(i, horizonMin) };
        return [{ ...at, model: 'raw', ...raw }, { ...at, model: 'mine', ...(o.mine ?? mine) }];
      }).flat()
    );
  // a multiplier coprime to every cluster size spreads the outcomes over events and days
  const u = (i: number) => ((i * 387) % 1000) / 1000;
  const good = (i: number) => (u(i) < 0.2 ? 0.56 : u(i) < 0.6 ? 0.53 : 0.5);

  it('passes a narrower band that covers 80%, loses less and still holds the moves the raw one holds', () => {
    const a = acceptBand(record(good), 'mine', 'raw');
    // every price that moved is inside the raw band, two thirds of them inside the narrower one
    expect(a.coverage).toBeCloseTo(0.8, 9);
    expect(a.high).toBeLessThan(0);
    expect(a.verdict).toBe('failed: covers 66.7% of the prices that moved in 30 min, the raw band 100.0%; covers 66.7% of the prices that moved in 120 min, the raw band 100.0%');
    // the same when most of those moves leave the raw band too
    const b = acceptBand(record(i => (u(i) < 0.12 ? 0.61 : u(i) < 0.2 ? 0.56 : u(i) < 0.9 ? 0.53 : 0.5)), 'mine', 'raw');
    expect(b).toMatchObject({ verdict: 'passed', accepted: true, events: 20, markets: 40, days: 10, n: 2000 });
    // and when every price moves: 81% of the moves is what an 80% band should hold, though the raw one holds them all
    expect(acceptBand(record(i => (u(i) < 0.19 ? 0.56 : 0.53)), 'mine', 'raw')).toMatchObject({ verdict: 'passed', horizons: [{ movedCoverage: 0.81, naiveMovedCoverage: 1 }, {}] });
  });

  it('refuses a band of almost no width that covers only prices that stood still', () => {
    const a = acceptBand(record(i => (u(i) < 0.2 ? 0.53 : 0.5), { mine: { q10: 0.499, q50: 0.5, q90: 0.501 } }), 'mine', 'raw');
    expect(a.coverage).toBeCloseTo(0.8, 9);
    expect(a.high).toBeLessThan(0);
    expect(a.accepted).toBe(false);
    expect(a.verdict).toContain('covers 0.0% of the prices that moved in 30 min');
  });

  it('refuses one horizon that misses too often behind a good pooled number', () => {
    const a = acceptBand(record((i, h) => (u(i) < (h === 120 ? 0.17 : 0.1) ? 0.61 : u(i) < (h === 120 ? 0.25 : 0.15) ? 0.56 : 0.53)), 'mine', 'raw');
    expect(a.coverage).toBeCloseTo(0.8, 9);
    expect(a.verdict).toBe('failed: coverage 75.0% at 120 min');
  });

  it('refuses a worse loss, and says nothing on thin evidence', () => {
    const wide = { q10: 0.1, q50: 0.5, q90: 0.609 };
    const worse = acceptBand(record(i => (u(i) < 0.2 ? 0.61 : 0.5), { mine: wide }), 'mine', 'raw');
    expect(worse.verdict).toBe('failed: pinball loss not shown to be as good as the raw band');
    expect(acceptBand(record(good, { events: 5 }), 'mine', 'raw')).toMatchObject({ verdict: 'collecting', accepted: false, events: 5 });
    expect(acceptBand([], 'mine', 'raw')).toMatchObject({ verdict: 'collecting', n: 0 });
  });
});

describe('scoredBands', () => {
  it('keeps the options comparison out of the record of the gate, its random walk too', () => {
    const band = (model: string, horizonMin: number) => ({ conditionId: '0xa', madeAtMin: 100, horizonMin, model, q10: 0.4, q50: 0.5, q90: 0.6, priceAtMade: 0.5, realized: 0.5 });
    const rows = scoredBands([band('logit-random-walk', 120), band('logit-random-walk', 240), band(OPTIONS_IMPLIED, 240)], () => 'e');
    expect(rows).toMatchObject([{ model: 'logit-random-walk', horizonMin: 120, event: 'e' }]);
  });
});
