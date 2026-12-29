// Is a forecaster calibrated well enough to trade its probabilities?
//
// "Calibration error under 0.05" cannot answer that on a few hundred markets:
// binned error is positive for a perfect forecaster too, by an amount that
// depends on the sample size, and nothing says how unsure the number is. This
// is an equivalence test instead. The forecaster has to SHOW that it is close
// to calibrated: the whole interval of the bias (does YES happen as often as
// it says?) and of the slope (does 80% mean 80%, or 65%?) must lie inside a
// fixed band. Too little data gives a wide interval, and a wide interval fails.
//
// The bands, the bins and the pass rates behind them are measured in
// docs/research/2026-12-29-calibration-gate.md; scripts/gate/calibration-sim.ts
// repeats the measurement.
import { clusterSe, studentFromNormal } from './cluster';
import { logit, sigmoid } from './prob';

export interface CalibrationObs {
  p: number;
  y: number;
  market: string;
  event: string;
  /** UTC day number */
  day: number;
}

export interface CalibrationRules {
  /** the interval of mean(outcome − forecast) must lie within ± this */
  maxBias: number;
  /** the interval of the slope of outcome on forecast, in log-odds, must lie within these; 1 = calibrated */
  minSlope: number;
  maxSlope: number;
  /** cap on the binned error once sampling noise is taken out */
  maxError: number;
}

/**
 * Chosen by simulation: with these a calibrated forecaster passes about as
 * often as under the old rule (ECE < 0.05) when markets are independent, one
 * that is 5 points off passes at most half as often, and one on the edge of a
 * band (slope 0.65 or 1.54, 6 points off) about one time in twenty or less.
 */
export const DEFAULT_CALIBRATION_RULES: CalibrationRules = { maxBias: 0.06, minSlope: 0.65, maxSlope: 1.54, maxError: 0.04 };

/** One-sided 95% on each side of each band. */
const Z = 1.644854;
/** A bin needs this many markets before its mean says anything; there are never more than MAX_BINS. */
const BIN_MARKETS = 60;
const MAX_BINS = 10;

export interface Bounds {
  value: number;
  low: number;
  high: number;
}

export interface CalibrationEvidence {
  /** mean(outcome − forecast): above 0 = YES happens more often than forecast */
  bias: Bounds;
  /** below 1 = overconfident, above 1 = underconfident */
  slope: Bounds;
  /** root-mean-square calibration error over equal-count bins, sampling noise subtracted; 0 = no error beyond noise */
  error: number;
}

const NO_BOUNDS: Bounds = { value: NaN, low: -Infinity, high: Infinity };

/** Widest 90% interval (5% in each tail) over the three groupings. */
function bounds(value: number, influence: number[], keyings: string[][]): Bounds {
  let half = 0;
  for (const keys of keyings) {
    const { se, clusters } = clusterSe(influence, keys);
    half = Math.max(half, clusters < 2 ? Infinity : se * studentFromNormal(Z, clusters - 1));
  }
  return { value, low: value - half, high: value + half };
}

/** Logistic regression of outcome on log-odds, no prior; undefined when the data cannot pin a slope down. */
function fitSlope(xs: number[], ys: number[]): { slope: number; influence: number[] } | undefined {
  const n = xs.length;
  let a = 0;
  let b = 1;
  for (let it = 0; it < 40; it++) {
    let ga = 0;
    let gb = 0;
    let haa = 0;
    let hab = 0;
    let hbb = 0;
    for (let i = 0; i < n; i++) {
      const q = sigmoid(a + b * xs[i]);
      const w = q * (1 - q);
      ga += ys[i] - q;
      gb += (ys[i] - q) * xs[i];
      haa += w;
      hab += w * xs[i];
      hbb += w * xs[i] * xs[i];
    }
    const det = haa * hbb - hab * hab;
    if (!(det > 1e-9 * haa * Math.max(1, hbb))) return undefined;
    const da = (hbb * ga - hab * gb) / det;
    const db = (haa * gb - hab * ga) / det;
    a += da;
    b += db;
    if (!(Math.abs(a) < 20 && Math.abs(b) < 20)) return undefined;
    if (Math.abs(da) + Math.abs(db) < 1e-9) {
      // each observation's pull on the slope: their mean is 0 and their clustered error is the slope's
      const influence = xs.map((x, i) => (n * (haa * x - hab) * (ys[i] - sigmoid(a + b * x))) / det);
      return { slope: b, influence };
    }
  }
  return undefined;
}

/** Root-mean-square gap between forecast and outcome over equal-count bins, minus what noise alone puts there. */
export function debiasedCalibrationError(samples: { p: number; y: number }[]): number {
  const n = samples.length;
  const bins = Math.min(MAX_BINS, Math.max(1, Math.floor(n / BIN_MARKETS)));
  if (n < 2 * bins) return 0;
  const sorted = [...samples].sort((a, b) => a.p - b.p);
  let total = 0;
  for (let b = 0; b < bins; b++) {
    const gaps = sorted.slice(Math.floor((b * n) / bins), Math.floor(((b + 1) * n) / bins)).map(s => s.y - s.p);
    const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
    const variance = gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / (gaps.length - 1);
    total += (gaps.length / n) * (mean * mean - variance / gaps.length);
  }
  return Math.sqrt(Math.max(0, total));
}

export function calibrationEvidence(obs: CalibrationObs[]): CalibrationEvidence {
  if (obs.length < 2) return { bias: NO_BOUNDS, slope: NO_BOUNDS, error: 0 };
  const keyings = [obs.map(o => o.market), obs.map(o => o.event), obs.map(o => String(o.day))];
  const gaps = obs.map(o => o.y - o.p);
  const fit = fitSlope(obs.map(o => logit(o.p)), obs.map(o => o.y));
  return {
    bias: bounds(gaps.reduce((s, g) => s + g, 0) / gaps.length, gaps, keyings),
    slope: fit ? bounds(fit.slope, fit.influence, keyings) : NO_BOUNDS,
    error: debiasedCalibrationError(obs),
  };
}
