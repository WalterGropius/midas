// Did a forecast band tell the truth, and did the model behind it earn its
// place over a random walk?
//
// A 10–90% band is used as the "normal noise" a predicted move must stand out
// from. That is only fair if the band really holds 80% of outcomes, and a
// neural forecaster is only worth its cost if its bands beat the one anybody
// can draw from recent volatility. Both questions are answered here from
// bands stored before the fact and prices realized after it.
import { OPTIONS_IMPLIED } from './optionsedge';
import { ADAPTIVE_BAND, pinball, WALK_BAND } from './forecast-local';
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
  /** the market's event; markets of one event move together. `acceptBand` clusters by it */
  event?: string;
  /** the price the band was drawn around; `acceptBand` needs it to tell which prices moved */
  last?: number;
}

/** The columns of `path_band` that are read. */
export interface StoredBand extends PathQuantiles {
  conditionId: string;
  madeAtMin: number;
  horizonMin: number;
  model: string;
  priceAtMade: number;
  realized?: number;
}

/**
 * The stored bands that have a realized price, with the event of their market.
 * Cases of the comparison with listed options are left out, its random walk
 * included: they are another experiment, scored in optionsedge.ts.
 */
export function scoredBands(bands: Iterable<StoredBand>, eventOf: (conditionId: string) => string | undefined): ScoredBand[] {
  const out: ScoredBand[] = [];
  const stored = [...bands];
  const caseOf = (b: StoredBand) => `${b.conditionId}:${b.madeAtMin}:${b.horizonMin}`;
  const others = new Set(stored.filter(b => b.model === OPTIONS_IMPLIED).map(caseOf));
  for (const b of stored) {
    if (b.realized === undefined || others.has(caseOf(b))) continue;
    out.push({ market: b.conditionId, event: eventOf(b.conditionId) || undefined, last: b.priceAtMade, madeAtMin: b.madeAtMin, horizonMin: b.horizonMin, model: b.model, q10: b.q10, q50: b.q50, q90: b.q90, realized: b.realized });
  }
  return out;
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
  /** 95% interval of `diff`: the wider of resampling markets (events in `acceptBand`) and resampling days */
  low: number;
  high: number;
  /** enough evidence, and the whole interval is below zero */
  beats: boolean;
}

const DAY_MIN = 1440;

/** Compares two forecasters on the cases both of them forecast. Every case is out of sample: it was stored first. */
export function compareBands(rows: ScoredBand[], model: string, naive: string, rules: BandRules = DEFAULT_BAND_RULES, seed = 11): BandComparison {
  return comparePairs(pairBands(rows, model, naive), model, naive, r => r.market, rules, seed);
}

interface BandPair {
  m: ScoredBand;
  b: ScoredBand;
}

function pairBands(rows: ScoredBand[], model: string, naive: string): BandPair[] {
  const key = (r: ScoredBand) => `${r.market}|${r.madeAtMin}|${r.horizonMin}`;
  const base = new Map(rows.filter(r => r.model === naive).map(r => [key(r), r]));
  return rows.filter(r => r.model === model && base.has(key(r))).map(m => ({ m, b: base.get(key(m))! }));
}

function comparePairs(pairs: BandPair[], model: string, naive: string, clusterOf: (r: ScoredBand) => string, rules: BandRules, seed: number): BandComparison {
  const n = pairs.length;
  const diffs = pairs.map(({ m, b }) => bandLoss(m, m.realized) - bandLoss(b, b.realized));
  const byDay = pairs.map(p => String(Math.floor(p.m.madeAtMin / DAY_MIN)));
  const mean = (f: (p: BandPair) => number) => (n ? pairs.reduce((s, p) => s + f(p), 0) / n : 0);
  const a = clusterInterval(diffs, pairs.map(p => clusterOf(p.m)), rules.resamples, seed);
  const d = clusterInterval(diffs, byDay, rules.resamples, seed + 1);
  const markets = new Set(pairs.map(p => p.m.market)).size;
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

/** What a recalibrated walk must show before the gate may use its band (scripts/sota/PREREG-adaptive-band.md). */
export const BAND_ACCEPTANCE = {
  minEvents: 8,
  /** pooled coverage, both horizons together */
  coverage: [0.78, 0.82],
  /** a pooled number can hide a horizon that misses too often: one narrower walk did (2026-12-21, 76.3% at 2 h) */
  minHorizonCoverage: 0.77,
  /**
   * How far coverage may fall behind the raw walk's among prices that moved.
   * Most prices do not move in half an hour, and those sit inside any band,
   * so a band of almost no width can still "cover 80%". A band that holds the
   * nominal 80% of the moves is right, however many more the raw one holds.
   */
  maxMovedDrop: 0.1,
  nominal: 0.8,
} as const;

export interface HorizonCoverage {
  horizonMin: number;
  n: number;
  coverage: number;
  naiveCoverage: number;
  /** cases in which the price moved at all */
  moved: number;
  movedCoverage: number;
  naiveMovedCoverage: number;
}

export interface BandAcceptance extends BandComparison {
  events: number;
  horizons: HorizonCoverage[];
  /** 'collecting', 'passed', or 'failed: …' with every rule that is not met */
  verdict: string;
  accepted: boolean;
}

/** May the gate use `model`, a narrower or wider version of `naive`? Loss intervals resample events and days. */
export function acceptBand(rows: ScoredBand[], model: string, naive: string, rules: BandRules = DEFAULT_BAND_RULES, seed = 11): BandAcceptance {
  const pairs = pairBands(rows, model, naive);
  const eventOf = (r: ScoredBand) => r.event || r.market;
  const c = comparePairs(pairs, model, naive, eventOf, rules, seed);
  const events = new Set(pairs.map(p => eventOf(p.m))).size;
  const share = (ps: BandPair[], of: (p: BandPair) => ScoredBand) => ps.filter(p => bandCovers(of(p), of(p).realized)).length / ps.length;
  const horizons = [...new Set(pairs.map(p => p.m.horizonMin))]
    .sort((a, b) => a - b)
    .map((horizonMin): HorizonCoverage => {
      const at = pairs.filter(p => p.m.horizonMin === horizonMin);
      const moved = at.filter(p => Math.abs(p.m.realized - (p.m.last ?? p.b.q50)) > 1e-9);
      const [movedCoverage, naiveMovedCoverage] = moved.length ? [share(moved, p => p.m), share(moved, p => p.b)] : [0, 0];
      return { horizonMin, n: at.length, coverage: share(at, p => p.m), naiveCoverage: share(at, p => p.b), moved: moved.length, movedCoverage, naiveMovedCoverage };
    });
  const verdict = (): string => {
    if (c.n < rules.minPairs || events < BAND_ACCEPTANCE.minEvents || c.days < rules.minDays) return 'collecting';
    const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
    const [low, high] = BAND_ACCEPTANCE.coverage;
    const failed: string[] = [];
    if (c.coverage < low || c.coverage > high) failed.push(`pooled coverage ${pct(c.coverage)} outside ${pct(low)} to ${pct(high)}`);
    for (const h of horizons) {
      if (h.coverage < BAND_ACCEPTANCE.minHorizonCoverage) failed.push(`coverage ${pct(h.coverage)} at ${h.horizonMin} min`);
      if (h.movedCoverage < Math.min(BAND_ACCEPTANCE.nominal, h.naiveMovedCoverage - BAND_ACCEPTANCE.maxMovedDrop)) {
        failed.push(`covers ${pct(h.movedCoverage)} of the prices that moved in ${h.horizonMin} min, the raw band ${pct(h.naiveMovedCoverage)}`);
      }
    }
    if (!(c.high <= 0)) failed.push('pinball loss not shown to be as good as the raw band');
    return failed.length ? `failed: ${failed.join('; ')}` : 'passed';
  };
  const v = verdict();
  return { ...c, events, horizons, verdict: v, accepted: v === 'passed' };
}

export interface AdaptiveBandRow extends BandAcceptance {
  /** what multiplies the raw walk's log-odds half-width now, by horizon */
  scales: { horizonMin: number; scale: number; scored: number }[];
}

/** The comparison the gate acts on, for the report; empty until a case has been scored for both bands. */
export function adaptiveBandRows(rows: ScoredBand[], scales: Iterable<{ model: string; horizonMin: number; scale: number; n: number }>): AdaptiveBandRow[] {
  const adaptive = acceptBand(rows, ADAPTIVE_BAND, WALK_BAND);
  if (adaptive.n === 0) return [];
  const mine = [...scales].filter(s => s.model === ADAPTIVE_BAND).map(s => ({ horizonMin: s.horizonMin, scale: s.scale, scored: s.n }));
  return [{ ...adaptive, scales: mine.sort((a, b) => a.horizonMin - b.horizonMin) }];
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
