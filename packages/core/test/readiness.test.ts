import { describe, expect, it } from 'vitest';
import { DEFAULT_READINESS_RULES, evaluateReadiness, expectedCalibrationError, hedgeWeights, maxStakeUsd, mulberry32, priceAt, type ForecastObs, type TradeObs } from '../src';
import { DEFAULT_RISK } from '../src';

const rules = { ...DEFAULT_READINESS_RULES, bootstraps: 400 };

/** `markets` markets of their own event, `per` forecasts each, over 30 days; the model is closer to the truth than the market by `skill`. */
function forecasts(markets: number, per: number, skill: number, seed = 7): ForecastObs[] {
  const rng = mulberry32(seed);
  const out: ForecastObs[] = [];
  for (let m = 0; m < markets; m++) {
    const truth = 0.1 + 0.8 * rng();
    const y = rng() < truth ? 1 : 0;
    for (let i = 0; i < per; i++) {
      const benchmark = Math.min(0.97, Math.max(0.03, truth + 0.25 * (rng() - 0.5)));
      out.push({ market: `m${m}`, event: `e${m}`, day: m % 30, model: benchmark + skill * (truth - benchmark), benchmark, y });
    }
  }
  return out;
}

const trades = (markets: number, pnl: (i: number) => number, closed = true): TradeObs[] =>
  Array.from({ length: markets * 3 }, (_, i) => ({ market: `m${i % markets}`, event: `e${i % markets}`, day: i % markets, pnlUsd: pnl(i), closed }));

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
    const openLosers: TradeObs[] = Array.from({ length: 40 }, (_, i) => ({ market: `open${i}`, day: i, pnlUsd: -5, closed: false }));
    const r = evaluateReadiness(forecasts(400, 1, 0.9), [...closedWinners, ...openLosers], rules);
    expect(r.pnlLow).toBeGreaterThan(0);
    expect(r.pnlLowWithOpen).toBeLessThan(0);
    expect(r.ready).toBe(false);
  });

  it('needs the trades to come from enough different markets', () => {
    const r = evaluateReadiness(forecasts(400, 1, 0.9), trades(3, () => 1).concat(trades(3, () => 1)).concat(trades(3, () => 1)).slice(0, 60), rules);
    expect(r.reasons.join(' ')).toContain('traded markets');
  });

  it('opens for a skilled, calibrated forecaster with a broad record', () => {
    const r = evaluateReadiness(forecasts(1500, 1, 0.9), trades(30, i => 1 + (i % 3)), rules);
    expect(r.reasons).toEqual([]);
    expect(r).toMatchObject({ ready: true, resolved: 1500, forecastEvents: 1500, forecastDays: 30, tradedEvents: 30, tradedDays: 30 });
  });

  it('closes when the same record is one bet counted many times', () => {
    const f = forecasts(1500, 1, 0.9);
    const t = trades(30, i => 1 + (i % 3));
    const open = (fs: ForecastObs[], ts: TradeObs[]) => evaluateReadiness(fs, ts, rules).reasons.join(' ');
    expect(open(f.map((x, i) => ({ ...x, event: `e${i % 19}` })), t)).toContain('forecasts from 19/20 events');
    expect(open(f, t.map(x => ({ ...x, event: 'one' })))).toContain('closed trades from 1/20 events');
    expect(open(f.map(x => ({ ...x, day: x.day! % 4 })), t)).toContain('4/5 days');
    // a day nobody recorded is not a day
    expect(open(f.map(({ day: _, ...x }) => x), t)).toContain('0/5 days');
  });

  it('judges profit by event: thirty winning markets of three events do not outweigh the rest', () => {
    // 28 events: 3 of 10 markets each that won, 25 of one market each that lost
    const t: TradeObs[] = Array.from({ length: 55 }, (_, i) => ({ market: `m${i}`, event: i < 30 ? `big${i % 3}` : `e${i}`, day: i % 25, pnlUsd: i < 30 ? 3 : -2, closed: true }));
    const perMarket = evaluateReadiness([], t.map(x => ({ ...x, event: x.market })), rules);
    const perEvent = evaluateReadiness([], t, rules);
    expect(perMarket.pnlLow).toBeGreaterThan(0);
    expect(perEvent.pnlLow).toBeLessThan(0);
    expect(perEvent.reasons).toContain('paper PnL 95% interval includes zero');
  });

  it('refuses an overconfident forecaster that beats the market, and says why', () => {
    const rng = mulberry32(21);
    // the truth is 35/65, the market says 50, the model says 25/75
    const f: ForecastObs[] = Array.from({ length: 2000 }, (_, i) => ({ market: `m${i}`, day: i % 30, model: i % 2 ? 0.75 : 0.25, benchmark: 0.5, y: rng() < (i % 2 ? 0.65 : 0.35) ? 1 : 0 }));
    const r = evaluateReadiness(f, trades(30, () => 1), rules);
    expect(r.brierDiffHigh).toBeLessThan(0);
    expect(r.ready).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/calibration slope 0\.\d+ \[.*needs whole interval within 0\.65 to 1\.54/);
    expect(r.ece).toBeCloseTo(expectedCalibrationError(f.map(x => ({ p: x.model, y: x.y }))), 12);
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
