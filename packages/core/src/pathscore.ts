// Did a forecast band tell the truth, and did the model behind it earn its
// place over a random walk?
//
// A 10–90% band is used as the "normal noise" a predicted move must stand out
// from. That is only fair if the band really holds 80% of outcomes, and a
// neural forecaster is only worth its cost if its bands beat the one anybody
// can draw from recent volatility. Both questions are answered here from
// bands stored before the fact and prices realized after it.
import { pinball } from './forecast-local';
import { mulberry32 } from './rng';

export interface PathQuantiles {
  q10: number;
  q50: number;
  q90: number;
}

/** A stored band whose horizon has passed. */
export interface ScoredBand extends PathQuantiles {
  market: string;
  madeAtMin: number;
  horizonMin: number;
  model: string;
  realized: number;
}

/** Mean pinball loss over the three quantiles; lower is better, wide and narrow bands both pay. */
export function bandLoss(b: PathQuantiles, realized: number): number {
  return (pinball(realized, b.q10, 0.1) + pinball(realized, b.q50, 0.5) + pinball(realized, b.q90, 0.9)) / 3;
}

/** Edges count as inside: prices sit on a tick grid and often do not move at all. */
export const bandCovers = (b: PathQuantiles, realized: number) => realized >= b.q10 - 1e-9 && realized <= b.q90 + 1e-9;

export interface BandRules {
  minPairs: number;
  minMarkets: number;
  /** distinct UTC days: markets move together on the same news */
  minDays: number;
  resamples: number;
}

export const DEFAULT_BAND_RULES: BandRules = { minPairs: 200, minMarkets: 8, minDays: 5, resamples: 2000 };

export interface BandComparison {
  model: string;
  naive: string;
  /** forecasts scored for both, same market, moment and horizon */
  n: number;
  markets: number;
  days: number;
  /** share of outcomes inside the band; 0.8 is right */
  coverage: number;
  naiveCoverage: number;
  loss: number;
  naiveLoss: number;
  /** mean of (model loss − naive loss); negative = the model is better */
  diff: number;
  /** 95% interval of `diff`: the wider of resampling markets and resampling days */
  low: number;
  high: number;
  /** enough evidence, and the whole interval is below zero */
  beats: boolean;
}

const DAY_MIN = 1440;

/** Compares two forecasters on the cases both of them forecast. Every case is out of sample: it was stored first. */
export function compareBands(rows: ScoredBand[], model: string, naive: string, rules: BandRules = DEFAULT_BAND_RULES, seed = 11): BandComparison {
  const key = (r: ScoredBand) => `${r.market}|${r.madeAtMin}|${r.horizonMin}`;
  const base = new Map(rows.filter(r => r.model === naive).map(r => [key(r), r]));
  const pairs = rows.filter(r => r.model === model && base.has(key(r))).map(m => ({ m, b: base.get(key(m))! }));
  const n = pairs.length;
  const diffs = pairs.map(({ m, b }) => bandLoss(m, m.realized) - bandLoss(b, b.realized));
  const byMarket = pairs.map(p => p.m.market);
  const byDay = pairs.map(p => String(Math.floor(p.m.madeAtMin / DAY_MIN)));
  const mean = (f: (p: (typeof pairs)[number]) => number) => (n ? pairs.reduce((s, p) => s + f(p), 0) / n : 0);
  const a = clusterInterval(diffs, byMarket, rules.resamples, seed);
  const d = clusterInterval(diffs, byDay, rules.resamples, seed + 1);
  const markets = new Set(byMarket).size;
  const days = new Set(byDay).size;
  const low = Math.min(a.low, d.low);
  const high = Math.max(a.high, d.high);
  return {
    model,
    naive,
    n,
    markets,
    days,
    coverage: mean(p => (bandCovers(p.m, p.m.realized) ? 1 : 0)),
    naiveCoverage: mean(p => (bandCovers(p.b, p.b.realized) ? 1 : 0)),
    loss: mean(p => bandLoss(p.m, p.m.realized)),
    naiveLoss: mean(p => bandLoss(p.b, p.b.realized)),
    diff: n ? diffs.reduce((s, x) => s + x, 0) / n : 0,
    low,
    high,
    beats: n >= rules.minPairs && markets >= rules.minMarkets && days >= rules.minDays && high < 0,
  };
}

/** Coverage and loss of one forecaster on its own, per horizon. */
export function bandRecord(rows: ScoredBand[], model: string): { horizonMin: number; n: number; markets: number; coverage: number; loss: number }[] {
  const byHorizon = new Map<number, ScoredBand[]>();
  for (const r of rows) if (r.model === model) byHorizon.set(r.horizonMin, [...(byHorizon.get(r.horizonMin) ?? []), r]);
  return [...byHorizon]
    .sort(([a], [b]) => a - b)
    .map(([horizonMin, rs]) => ({
      horizonMin,
      n: rs.length,
      markets: new Set(rs.map(r => r.market)).size,
      coverage: rs.filter(r => bandCovers(r, r.realized)).length / rs.length,
      loss: rs.reduce((s, r) => s + bandLoss(r, r.realized), 0) / rs.length,
    }));
}

/** 95% interval of a mean when observations sharing a key are not independent: resamples whole keys. */
function clusterInterval(values: number[], keys: string[], resamples: number, seed: number): { low: number; high: number } {
  const clusters = new Map<string, { sum: number; n: number }>();
  values.forEach((v, i) => {
    const c = clusters.get(keys[i]) ?? { sum: 0, n: 0 };
    clusters.set(keys[i], { sum: c.sum + v, n: c.n + 1 });
  });
  const cl = [...clusters.values()];
  // one cluster says nothing about how much clusters differ
  if (cl.length < 2) return { low: -Infinity, high: Infinity };
  const rng = mulberry32(seed);
  const means: number[] = [];
  for (let b = 0; b < resamples; b++) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < cl.length; i++) {
      const c = cl[Math.floor(rng() * cl.length)];
      sum += c.sum;
      n += c.n;
    }
    means.push(sum / n);
  }
  means.sort((x, y) => x - y);
  return { low: means[Math.floor(0.025 * resamples)], high: means[Math.min(resamples - 1, Math.floor(0.975 * resamples))] };
}
