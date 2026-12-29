// How sure a mean is when the observations behind it are not independent.
//
// Markets of one event settle on one result, and markets touched on one day
// move on the same news. Counting them one by one makes a single lucky bet
// look like a track record. So every interval here resamples whole clusters,
// and when a sample can be grouped several ways (market, event, UTC day) the
// widest answer is the one to use: nobody knows in advance which grouping
// carries the dependence.
import { mulberry32 } from './rng';

export interface ClusterValue {
  /** observations that share an outcome share a cluster */
  cluster: string;
  value: number;
}

export interface Interval {
  mean: number;
  low: number;
  high: number;
  /** observations */
  n: number;
  clusters: number;
}

export interface BootstrapOptions {
  resamples?: number;
  /** two-sided coverage, default 0.95 */
  confidence?: number;
  seed?: number;
}

/** Mean with a percentile interval from resampling whole clusters. */
export function clusterBootstrap(rows: ClusterValue[], opts: BootstrapOptions = {}): Interval {
  return clusterRatio(rows.map(r => ({ cluster: r.cluster, num: r.value, den: 1 })), opts);
}

/** Σ num ÷ Σ den, e.g. profit per dollar staked, with the same whole-cluster resampling. */
export function clusterRatio(rows: { cluster: string; num: number; den: number }[], opts: BootstrapOptions = {}): Interval {
  const byCluster = new Map<string, { num: number; den: number }>();
  let n = 0;
  for (const r of rows) {
    if (!Number.isFinite(r.num) || !Number.isFinite(r.den)) continue;
    const c = byCluster.get(r.cluster) ?? { num: 0, den: 0 };
    c.num += r.num;
    c.den += r.den;
    n++;
    byCluster.set(r.cluster, c);
  }
  if (n === 0) return { mean: 0, low: 0, high: 0, n: 0, clusters: 0 };
  // flat arrays: a backtest runs this loop a few hundred million times
  const nums = Float64Array.from([...byCluster.values()], c => c.num);
  const dens = Float64Array.from([...byCluster.values()], c => c.den);
  const sum = (xs: Float64Array) => xs.reduce((s, x) => s + x, 0);
  const B = opts.resamples ?? 2000;
  const tail = (1 - (opts.confidence ?? 0.95)) / 2;
  const rng = mulberry32(opts.seed ?? 42);
  const means = new Float64Array(B);
  for (let b = 0; b < B; b++) {
    let num = 0;
    let den = 0;
    for (let i = 0; i < nums.length; i++) {
      const k = Math.floor(rng() * nums.length);
      num += nums[k];
      den += dens[k];
    }
    means[b] = num / den;
  }
  means.sort();
  const q = (p: number) => means[Math.min(B - 1, Math.max(0, Math.floor(p * B)))];
  return { mean: sum(nums) / sum(dens), low: q(tail), high: q(1 - tail), n, clusters: nums.length };
}

export interface EventDayValue {
  /** what the observation is about; repeated rows on it are one cluster */
  market: string;
  event: string;
  /** UTC day number, see `utcDay` */
  day: number;
  value: number;
}

export interface EventDayInterval {
  mean: number;
  low: number;
  high: number;
  n: number;
  markets: number;
  events: number;
  days: number;
}

/** Fewer days than this and resampling them says nothing about how much days differ. */
export const MIN_DAYS = 5;

export const utcDay = (ms: number) => Math.floor(ms / 86_400_000);

/**
 * The widest of the intervals that resample markets, events and UTC days.
 * Markets are in there because the outcomes of one event can also cancel
 * (one of ten candidates wins), which makes the event interval the narrower.
 * A grouping with one cluster has nothing to resample and widens nothing, so
 * the caller has to ask for enough events and days before it trusts `low`.
 */
export function eventDayBootstrap(rows: EventDayValue[], opts: BootstrapOptions = {}): EventDayInterval {
  const by = (key: (r: EventDayValue) => string) => clusterBootstrap(rows.map(r => ({ cluster: key(r), value: r.value })), opts);
  const market = by(r => r.market);
  // no event with two markets: the same clusters under another name
  const event = new Set(rows.map(r => r.event)).size === new Set(rows.map(r => r.market)).size ? market : by(r => r.event);
  const day = by(r => String(r.day));
  return {
    mean: market.mean,
    low: Math.min(market.low, event.low, day.low),
    high: Math.max(market.high, event.high, day.high),
    n: market.n,
    markets: market.clusters,
    events: event.clusters,
    days: day.clusters,
  };
}

/**
 * Standard error of a mean from the sums of its deviations per cluster, with
 * the G/(G−1) correction. One cluster says nothing about how clusters differ,
 * so its error is infinite.
 */
export function clusterSe(values: number[], keys: string[]): { se: number; clusters: number } {
  const n = values.length;
  const mean = n ? values.reduce((s, v) => s + v, 0) / n : 0;
  const sums = new Map<string, number>();
  values.forEach((v, i) => sums.set(keys[i], (sums.get(keys[i]) ?? 0) + v - mean));
  const g = sums.size;
  if (g < 2) return { se: Infinity, clusters: g };
  let ss = 0;
  for (const s of sums.values()) ss += s * s;
  return { se: Math.sqrt((g / (g - 1)) * ss) / n, clusters: g };
}

/** Upper tail of the normal distribution, accurate in relative terms far into the tail (Numerical Recipes erfcc). */
export function normalTail(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * x);
  const c = [-1.26551223, 1.00002368, 0.37409196, 0.09678418, -0.18628806, 0.27886807, -1.13520398, 1.48851587, -0.82215223, 0.17087277];
  const erfc = t * Math.exp(-x * x + c.reduceRight((acc, k) => acc * t + k, 0));
  return z >= 0 ? erfc / 2 : 1 - erfc / 2;
}

// Wallace's normal approximation to Student's t: good to about 1% of the
// quantile from 3 degrees of freedom up, which is what a cluster count needs.
const wallace = (df: number) => (8 * df + 1) / (8 * df + 3);

/** One-sided p-value of a t statistic. */
export function studentTail(t: number, df: number): number {
  if (!(df >= 1) || Number.isNaN(t)) return 1;
  const p = normalTail(wallace(df) * Math.sqrt(df * Math.log1p((t * t) / df)));
  return t >= 0 ? p : 1 - p;
}

/** The t value whose upper tail is that of the normal value `z`: 1.645 at 5% becomes 1.73 with 19 degrees of freedom. */
export function studentFromNormal(z: number, df: number): number {
  if (!(df >= 1)) return Infinity;
  return Math.sqrt(df * Math.expm1((z / wallace(df)) ** 2 / df));
}
