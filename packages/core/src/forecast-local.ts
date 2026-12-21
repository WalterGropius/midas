// Local fallback forecaster, used when the Modal TimesFM service is not
// configured or is down. A driftless random walk in log-odds with EWMA
// volatility — the honest baseline any fancier model must beat.
import { clampProb, logit, sigmoid } from './prob';

export interface PathForecast {
  point: number[];
  q10: number[];
  q90: number[];
  model: string;
}

const Z90 = 1.2815515655446004;

export function ewmaLogitVol(closes: number[], lambda = 0.94): number {
  if (closes.length < 3) return 0.05;
  let v = 0;
  let init = false;
  for (let i = 1; i < closes.length; i++) {
    const r = logit(closes[i]) - logit(closes[i - 1]);
    if (!init) {
      v = r * r;
      init = true;
    } else v = lambda * v + (1 - lambda) * r * r;
  }
  return Math.max(0.005, Math.sqrt(v));
}

export function randomWalkForecast(closes: number[], horizon: number): PathForecast {
  const last = clampProb(closes[closes.length - 1] ?? 0.5);
  const sigma = ewmaLogitVol(closes);
  const l0 = logit(last);
  const point: number[] = [];
  const q10: number[] = [];
  const q90: number[] = [];
  for (let h = 1; h <= horizon; h++) {
    const s = sigma * Math.sqrt(h);
    point.push(last);
    q10.push(sigmoid(l0 - Z90 * s));
    q90.push(sigmoid(l0 + Z90 * s));
  }
  return { point, q10, q90, model: 'logit-random-walk' };
}

/** Linear-interpolated quantile of an ascending array. */
function quantileSorted(xs: number[], q: number): number {
  const pos = (xs.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}

export const EMPIRICAL_MIN_CHANGES = 30;

/**
 * The same driftless walk, but the band at each horizon is read off the h-step
 * log-odds changes the window actually contains instead of a Gaussian widened
 * by √h. Forward-filled prices sit still and then jump, which a normal curve
 * fits badly. Each change counts with both signs, so the band has no drift.
 * Measured against the random walk in docs/research/2026-12-21-sota.md; the
 * engine uses whichever that measurement supports.
 */
export function empiricalWalkForecast(closes: number[], horizon: number): PathForecast {
  const base = randomWalkForecast(closes, horizon);
  const ls = closes.map(logit);
  const l0 = logit(clampProb(closes[closes.length - 1] ?? 0.5));
  const floor = Z90 * 0.005;
  const q10 = [...base.q10];
  const q90 = [...base.q90];
  for (let h = 1; h <= horizon; h++) {
    const n = ls.length - h;
    if (n < EMPIRICAL_MIN_CHANGES) continue; // too little history at this horizon: keep the Gaussian band
    const abs: number[] = [];
    for (let i = 0; i < n; i++) abs.push(Math.abs(ls[i + h] - ls[i]));
    abs.sort((a, b) => a - b);
    // the 90% point of {+d, −d} is the 80% point of |d|
    const half = Math.max(floor, quantileSorted(abs, 0.8));
    q10[h - 1] = sigmoid(l0 - half);
    q90[h - 1] = sigmoid(l0 + half);
  }
  return { point: base.point, q10, q90, model: 'logit-empirical-walk' };
}

/** Pinball loss of a quantile forecast; lower is better. */
export function pinball(y: number, q: number, tau: number): number {
  const d = y - q;
  return d >= 0 ? tau * d : (tau - 1) * d;
}
