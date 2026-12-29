import { describe, expect, it } from 'vitest';
import { bandCentre, blackCall, digitalBand, impliedAbove, normCdf, normInv, thresholdQuestion, type OptionSlice } from '../src/implied';
import { mulberry32 } from '../src/rng';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 29);
const strikes = Array.from({ length: 41 }, (_, i) => 80 + i);
const slice = (days: number, forward: number, iv: (k: number) => number): OptionSlice => ({ expiryMs: NOW + days * DAY, forward, points: strikes.map(strike => ({ strike, iv: iv(strike) })) });

describe('option prices', () => {
  it('match textbook values', () => {
    expect(normCdf(1.96)).toBeCloseTo(0.9750021, 6);
    expect(normCdf(-1)).toBeCloseTo(0.1586553, 6);
    expect(normInv(0.9)).toBeCloseTo(1.2815516, 5);
    // at the money: F · (2Φ(σ√T/2) − 1)
    expect(blackCall(100, 100, 1, 0.2)).toBeCloseTo(7.965567, 4);
    // Hull's example (S=42, K=40, r=10%, σ=20%, T=0.5) as a forward: 4.7594 · e^{rT}
    expect(blackCall(42 * Math.exp(0.05), 40, 0.5, 0.2)).toBeCloseTo(4.7594 * Math.exp(0.05), 3);
  });
});

describe('probability above a strike', () => {
  const d2 = (f: number, k: number, years: number, iv: number) => Math.log(f / k) / (iv * Math.sqrt(years)) - (iv * Math.sqrt(years)) / 2;

  it('is N(d2) when the smile is flat', () => {
    const s = [slice(7, 100, () => 0.5), slice(30, 100, () => 0.5)];
    for (const k of [90, 100, 107.3]) expect(impliedAbove(s, k, NOW + 7 * DAY, NOW)).toBeCloseTo(normCdf(d2(100, k, 7 / 365, 0.5)), 3);
    // between two expiries, too: equal volatility means variance linear in time
    expect(impliedAbove(s, 95, NOW + 15 * DAY, NOW)).toBeCloseTo(normCdf(d2(100, 95, 15 / 365, 0.5)), 3);
    // and before the first one
    expect(impliedAbove(s, 95, NOW + 2 * DAY, NOW)).toBeCloseTo(normCdf(d2(100, 95, 2 / 365, 0.5)), 3);
  });

  it('adds the skew: a smile falling in the strike makes a digital dearer than N(d2)', () => {
    const T = 30 / 365;
    const iv = (k: number) => 0.6 - 0.005 * (k - 100);
    const got = impliedAbove([slice(30, 100, iv)], 105, NOW + 30 * DAY, NOW)!;
    const d = d2(100, 105, T, iv(105));
    const vega = 100 * Math.exp(-((d + iv(105) * Math.sqrt(T)) ** 2) / 2) / Math.sqrt(2 * Math.PI) * Math.sqrt(T);
    // closed form: N(d2) − vega · ∂σ/∂K
    expect(got).toBeCloseTo(normCdf(d) + vega * 0.005, 3);
    expect(got - normCdf(d)).toBeGreaterThan(0.04);
  });

  it('interpolates variance and the forward, not volatility', () => {
    const s = [slice(5, 100, () => 0.4), slice(10, 102, () => 0.8)];
    const total = (0.4 ** 2 * 5 + 0.4 * (0.8 ** 2 * 10 - 0.4 ** 2 * 5)) / 365;
    const f = 100 * 1.02 ** 0.4;
    expect(impliedAbove(s, 100, NOW + 7 * DAY, NOW)).toBeCloseTo(normCdf(Math.log(f / 100) / Math.sqrt(total) - Math.sqrt(total) / 2), 4);
  });

  it('has no answer where nothing is listed', () => {
    const s = [slice(5, 100, () => 0.5), slice(10, 100, () => 0.5)];
    expect(impliedAbove(s, 130, NOW + 7 * DAY, NOW)).toBeUndefined();
    expect(impliedAbove(s, 100, NOW + 11 * DAY, NOW)).toBeUndefined();
    expect(impliedAbove(s, 100, NOW - 1, NOW)).toBeUndefined();
  });
});

describe('the band of a yes/no price', () => {
  it('holds 80% of simulated prices, at any volatility', () => {
    const rng = mulberry32(5);
    const normal = () => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
    for (const iv of [0.3, 0.9]) {
      const [T, h] = [2 / 365, 0.5 / 365];
      const price = (f: number, t: number) => normCdf((Math.log(f / 101) - (iv * iv * t) / 2) / (iv * Math.sqrt(t)));
      const p = price(100, T);
      const band = digitalBand(p, 2 * DAY, 0.5 * DAY)!;
      const later = Array.from({ length: 20_000 }, () => price(100 * Math.exp(iv * Math.sqrt(h) * normal() - (iv * iv * h) / 2), T - h));
      const share = (q: number) => later.filter(x => x <= q).length / later.length;
      expect(share(band.q10)).toBeCloseTo(0.1, 1.7);
      expect(share(band.q50)).toBeCloseTo(0.5, 1.7);
      expect(share(band.q90)).toBeCloseTo(0.9, 1.7);
      expect(later.reduce((s, x) => s + x, 0) / later.length).toBeCloseTo(p, 1.9);
    }
  });

  it('remembers what it was drawn from, and ends with the market', () => {
    const band = digitalBand(0.7, 2 * DAY, DAY)!;
    expect(band.q50).toBeGreaterThan(0.7);
    expect(bandCentre(band.q50, 2 * DAY, DAY)).toBeCloseTo(0.7, 6);
    expect(digitalBand(0.7, DAY, DAY)).toBeUndefined();
  });
});

describe('which questions are a price at one moment', () => {
  it('reads threshold questions', () => {
    expect(thresholdQuestion('Will the price of Bitcoin be above $46,000 on December 30?')).toEqual({ asset: 'BTC', strike: 46_000, above: true });
    expect(thresholdQuestion('Ethereum above 1,610 on December 29, 4PM ET?')).toEqual({ asset: 'ETH', strike: 1610, above: true });
    expect(thresholdQuestion('Will the price of Bitcoin be less than $38,000 on December 30?')).toEqual({ asset: 'BTC', strike: 38_000, above: false });
  });
  it('leaves out touches, ranges and other coins', () => {
    for (const q of ['Will Bitcoin reach $57,000 on December 29?', 'Will Bitcoin dip to $40,000 in December?', 'Will the price of Bitcoin be between $46,000 and $48,000 on December 30?', 'Will the price of Solana be above $90 on December 30?', 'Bitcoin Up or Down on December 30?']) expect(thresholdQuestion(q)).toBeUndefined();
  });
});
