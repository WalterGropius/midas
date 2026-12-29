// What listed options say about "will BTC be above $X at time T".
//
// The probability is the price of a digital, read off the smile as a narrow
// call spread: −∂C/∂K = N(d2) − vega · ∂σ/∂K, so the skew is in it. Between
// two listed expiries total variance is interpolated at equal moneyness.
// Nothing is extrapolated: a strike or a date outside what is listed has no
// answer. The result is a risk-neutral probability, which over a few days
// differs from a real-world one by far less than the gaps being measured.
//
// The second half turns a probability into a forecast of the MARKET PRICE some
// hours ahead, so that it can be scored like any other price band.

export interface SmilePoint {
  strike: number;
  /** annualized, 0.5 = 50% */
  iv: number;
}

export interface OptionSlice {
  expiryMs: number;
  /** forward price for this expiry */
  forward: number;
  points: SmilePoint[];
}

const YEAR_MS = 365 * 86_400_000;

/** Standard normal distribution function (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const tail = 0.5 * t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z);
  return x >= 0 ? 1 - tail : tail;
}

/** Its inverse, by bisection on normCdf so that the two always agree. */
export function normInv(p: number): number {
  let lo = -8;
  let hi = 8;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (normCdf(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Undiscounted Black-76 call on a forward. `years` > 0 and `iv` > 0. */
export function blackCall(forward: number, strike: number, years: number, iv: number): number {
  const s = iv * Math.sqrt(years);
  const d1 = Math.log(forward / strike) / s + s / 2;
  return forward * normCdf(d1) - strike * normCdf(d1 - s);
}

/** Volatility at a log-moneyness ln(K/F), linear between the listed strikes; undefined outside them. */
function ivAt(slice: OptionSlice, k: number): number | undefined {
  let below: { k: number; iv: number } | undefined;
  let above: { k: number; iv: number } | undefined;
  for (const p of slice.points) {
    const at = Math.log(p.strike / slice.forward);
    if (at <= k && (!below || at > below.k)) below = { k: at, iv: p.iv };
    if (at >= k && (!above || at < above.k)) above = { k: at, iv: p.iv };
  }
  if (!below || !above) return undefined;
  return above.k === below.k ? below.iv : below.iv + ((above.iv - below.iv) * (k - below.k)) / (above.k - below.k);
}

/**
 * Half-width of the call spread, as a fraction of the strike. A wide one blurs
 * the last hours (0.25% cost up to 0.2 points at five hours); a much narrower
 * one would show the rounding of normCdf.
 */
const SPREAD = 0.001;

/** Probability that the price is above `strike` at `atMs`, or undefined where nothing listed brackets it. */
export function impliedAbove(slices: OptionSlice[], strike: number, atMs: number, nowMs: number): number | undefined {
  const years = (atMs - nowMs) / YEAR_MS;
  const listed = slices.filter(s => s.expiryMs > nowMs && s.forward > 0).sort((a, b) => a.expiryMs - b.expiryMs);
  const after = listed.find(s => s.expiryMs >= atMs);
  if (!(years > 0) || !(strike > 0) || !after) return undefined;
  const before = after.expiryMs === atMs ? after : listed.filter(s => s.expiryMs < atMs).pop();
  // before the first listed expiry its volatility is all there is: variance grows evenly from now
  const w = !before ? 0 : after === before ? 1 : (atMs - before.expiryMs) / (after.expiryMs - before.expiryMs);
  const forward = before ? before.forward * (after.forward / before.forward) ** w : after.forward;
  const variance = (s: OptionSlice, k: number) => {
    const iv = ivAt(s, k);
    return iv === undefined ? undefined : (iv * iv * (s.expiryMs - nowMs)) / YEAR_MS;
  };
  const call = (K: number): number | undefined => {
    const k = Math.log(K / forward);
    const far = variance(after, k);
    if (far === undefined) return undefined;
    let total: number;
    if (!before) total = (far * (atMs - nowMs)) / (after.expiryMs - nowMs);
    else {
      const near = variance(before, k);
      if (near === undefined) return undefined;
      total = near + (far - near) * w;
    }
    return total > 0 ? blackCall(forward, K, years, Math.sqrt(total / years)) : undefined;
  };
  const h = SPREAD * strike;
  const lo = call(strike - h);
  const hi = call(strike + h);
  if (lo === undefined || hi === undefined) return undefined;
  return Math.min(1, Math.max(0, (lo - hi) / (2 * h)));
}

export interface PriceQuantiles {
  q10: number;
  q50: number;
  q90: number;
}

const Z90 = 1.2815515655446004;
/** the tightest prices the venue can quote */
const FLOOR = 0.0005;

/**
 * Where the price of a yes/no market on a level will be `horizonMs` from now,
 * if it is `p` now and pays at `lifeMs`.
 *
 * With Black dynamics the price is N(d), and d after h of T is
 * (d√T + z√h) / √(T − h) for a standard normal z. Volatility drops out: a
 * higher one moves the coin more but also makes each dollar matter less, and
 * `p` already carries it. So q10/q50/q90 are that expression at z = −1.28, 0
 * and 1.28. The mean stays `p` (a price has no drift) while the median leans
 * away from 50%, because most markets are decided before they end.
 *
 * Feeding it the options' probability gives the options' forecast; feeding it
 * the market's own price gives the same band around the market's opinion. The
 * two differ only in where they stand, which is the question being asked.
 */
export function digitalBand(p: number, lifeMs: number, horizonMs: number): PriceQuantiles | undefined {
  if (!(horizonMs > 0) || !(lifeMs > horizonMs)) return undefined;
  const d = normInv(Math.min(1 - FLOOR, Math.max(FLOOR, p)));
  const f = horizonMs / lifeMs;
  const at = (z: number) => normCdf((d + z * Math.sqrt(f)) / Math.sqrt(1 - f));
  return { q10: at(-Z90), q50: at(0), q90: at(Z90) };
}

/** The probability a band was drawn from: the inverse of `digitalBand` at its median. */
export function bandCentre(q50: number, lifeMs: number, horizonMs: number): number {
  return normCdf(normInv(q50) * Math.sqrt(1 - horizonMs / lifeMs));
}

export interface ThresholdQuestion {
  asset: 'BTC' | 'ETH';
  strike: number;
  /** true: YES pays above the strike; false: below */
  above: boolean;
}

/**
 * "Will the price of Bitcoin be above $46,000 on December 30?" — a price at one
 * moment. "Reach", "dip to" and "hit" pay if a level is touched at any time
 * before the end, which is a different and dearer bet, so they are left out,
 * as are ranges.
 */
export function thresholdQuestion(question: string): ThresholdQuestion | undefined {
  const m = /^(?:will the price of )?(bitcoin|ethereum)(?: be)? (above|greater than|below|less than) \$?(\d[\d,]*(?:\.\d+)?)(k?) on /i.exec(question.trim());
  if (!m) return undefined;
  const strike = Number(m[3].replace(/,/g, '')) * (m[4] ? 1000 : 1);
  if (!(strike > 0)) return undefined;
  return { asset: m[1].toLowerCase() === 'bitcoin' ? 'BTC' : 'ETH', strike, above: /above|greater/i.test(m[2]) };
}
