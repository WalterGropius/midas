import { describe, expect, it } from 'vitest';
import { DEFAULT_READINESS_RULES, evaluateReadiness, hedgeWeights, maxStakeUsd, mulberry32, priceAt, type ForecastObs, type TradeObs } from '../src';
import { DEFAULT_RISK } from '../src';

const rules = { ...DEFAULT_READINESS_RULES, bootstraps: 400 };

/** `markets` markets, `per` forecasts each; the model is closer to the truth than the market by `skill`. */
function forecasts(markets: number, per: number, skill: number, seed = 7): ForecastObs[] {
  const rng = mulberry32(seed);
  const out: ForecastObs[] = [];
  for (let m = 0; m < markets; m++) {
    const truth = 0.1 + 0.8 * rng();
    const y = rng() < truth ? 1 : 0;
    for (let i = 0; i < per; i++) {
      const benchmark = Math.min(0.97, Math.max(0.03, truth + 0.25 * (rng() - 0.5)));
      out.push({ market: `m${m}`, model: benchmark + skill * (truth - benchmark), benchmark, y });
    }
  }
  return out;
}

const trades = (markets: number, pnl: (i: number) => number, closed = true): TradeObs[] =>
  Array.from({ length: markets * 3 }, (_, i) => ({ market: `m${i % markets}`, pnlUsd: pnl(i), closed }));

describe('readiness gate', () => {
  it('counts markets, not headlines: 300 forecasts on 10 markets is 10 observations', () => {
    const r = evaluateReadiness(forecasts(10, 30, 0.9), trades(30, () => 1), rules);
    expect(r.forecastRows).toBe(300);
    expect(r.resolved).toBe(10);
    expect(r.ready).toBe(false);
    expect(r.reasons.join(' ')).toContain('10/300 resolved markets');
  });

  it('wants the Brier advantage to be significant, not merely positive', () => {
    // a model exactly as noisy as the market beats it about half the time by luck alone
    const rng = mulberry32(3);
    const noisy = forecasts(300, 1, 0).map(f => ({ ...f, model: Math.min(0.97, Math.max(0.03, f.benchmark + 0.1 * (rng() - 0.5))) }));
    const lucky = evaluateReadiness(noisy, trades(30, () => 1), rules);
    expect(lucky.reasons.join(' ')).toMatch(/does not beat|not significant/);
    const skilled = evaluateReadiness(forecasts(400, 1, 0.9), trades(30, () => 1), rules);
    expect(skilled.brierDiffHigh).toBeLessThan(0);
    expect(skilled.reasons.join(' ')).not.toMatch(/does not beat|not significant/);
  });

  it('marks open positions: closing winners and holding losers does not pass', () => {
    const closedWinners = trades(30, () => 2);
    const openLosers: TradeObs[] = Array.from({ length: 40 }, (_, i) => ({ market: `open${i}`, pnlUsd: -5, closed: false }));
    const r = evaluateReadiness(forecasts(400, 1, 0.9), [...closedWinners, ...openLosers], rules);
    expect(r.pnlLow).toBeGreaterThan(0);
    expect(r.pnlLowWithOpen).toBeLessThan(0);
    expect(r.ready).toBe(false);
  });

  it('needs the trades to come from enough different markets', () => {
    const r = evaluateReadiness(forecasts(400, 1, 0.9), trades(3, () => 1).concat(trades(3, () => 1)).concat(trades(3, () => 1)).slice(0, 60), rules);
    expect(r.reasons.join(' ')).toContain('traded markets');
  });

  it('ignores rows that are not numbers', () => {
    const r = evaluateReadiness([{ market: 'a', model: NaN, benchmark: 0.5, y: 1 }], [{ market: 'a', pnlUsd: NaN, closed: true }], rules);
    expect(r.resolved).toBe(0);
    expect(Number.isFinite(r.pnlLow)).toBe(true);
  });
});

describe('fail-closed arithmetic', () => {
  it('a limit that is not a number allows no stake', () => {
    const acct = { equityUsd: NaN, cashUsd: 100, peakEquityUsd: 100, dayStartEquityUsd: 100, exposureUsd: 0, openPositions: 0, exposureInMarketUsd: 0 };
    expect(maxStakeUsd(acct, DEFAULT_RISK).usd).toBe(0);
  });

  it('one bad loss does not poison every weight', () => {
    const w = hedgeWeights([1, NaN, 2]);
    expect(w.every(Number.isFinite)).toBe(true);
    expect(w[0]).toBeGreaterThan(w[1]);
  });

  it('a reference price never reads the bar that is still forming', () => {
    const bars = [
      { tsMs: 0, close: 0.5 },
      { tsMs: 60_000, close: 0.6 },
    ];
    // news at 90 s: the 60 s bar closes at 120 s and already contains the reaction
    expect(priceAt(bars, 90_000)).toBe(0.5);
    expect(priceAt(bars, 120_000)).toBe(0.6);
    expect(priceAt(bars, 30_000)).toBeUndefined();
  });
});
