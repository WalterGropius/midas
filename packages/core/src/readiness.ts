// The statistics behind the live-trading readiness gate.
//
// Forecasts on one market share one outcome and trades on one market share
// one price path, so the unit of evidence is the market, not the headline or
// the fill. Everything here collapses to one observation per market and
// resamples whole markets; a track record that rests on a handful of markets
// cannot pass however many signals it holds.
import { brier, expectedCalibrationError, type ProbSample } from './prob';
import { mulberry32 } from './rng';

export interface ForecastObs {
  /** cluster key: the market the forecast was about */
  market: string;
  /** the probability the system would trade on */
  model: number;
  /** the market price at the moment that probability was produced */
  benchmark: number;
  /** resolution: 1 / 0 (or fractional) */
  y: number;
}

export interface TradeObs {
  market: string;
  /** realized PnL net of entry and exit fees, plus unrealized PnL for open positions */
  pnlUsd: number;
  closed: boolean;
}

export interface ReadinessRules {
  /** distinct resolved markets */
  minResolved: number;
  maxEce: number;
  /** closed trades */
  minTrades: number;
  /** distinct markets behind those trades */
  minTradedMarkets: number;
  bootstraps: number;
}

export const DEFAULT_READINESS_RULES: ReadinessRules = { minResolved: 300, maxEce: 0.05, minTrades: 50, minTradedMarkets: 20, bootstraps: 2000 };

export interface ReadinessReport {
  ready: boolean;
  /** distinct resolved markets with a paired forecast and benchmark */
  resolved: number;
  /** raw forecast rows before clustering */
  forecastRows: number;
  brierModel: number;
  brierMarket: number;
  /** 95th percentile of (model Brier − market Brier) over market resamples; must be below 0 */
  brierDiffHigh: number;
  ece: number;
  tradeCount: number;
  tradedMarkets: number;
  meanPnl: number;
  /** 5th percentile of mean PnL per market, closed trades only */
  pnlLow: number;
  /** the same with open positions marked to market */
  pnlLowWithOpen: number;
  reasons: string[];
}

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
}

/** Means of `values` over `n` resamples with replacement, sorted ascending. */
function bootstrapMeans(values: number[], n: number, rng: () => number): number[] {
  const out: number[] = [];
  if (values.length === 0) return out;
  for (let b = 0; b < n; b++) {
    let s = 0;
    for (let i = 0; i < values.length; i++) s += values[Math.floor(rng() * values.length)];
    out.push(s / values.length);
  }
  return out.sort((a, b) => a - b);
}

export function evaluateReadiness(forecasts: ForecastObs[], trades: TradeObs[], rules: ReadinessRules = DEFAULT_READINESS_RULES, seed = 42): ReadinessReport {
  const rng = mulberry32(seed);
  const valid = forecasts.filter(f => [f.model, f.benchmark, f.y].every(Number.isFinite));
  // one observation per market: the average forecast against the average price
  const byMarket = new Map<string, { model: number; benchmark: number; y: number; n: number }>();
  for (const f of valid) {
    const e = byMarket.get(f.market) ?? { model: 0, benchmark: 0, y: f.y, n: 0 };
    e.model += f.model;
    e.benchmark += f.benchmark;
    e.n++;
    byMarket.set(f.market, e);
  }
  const clustered = [...byMarket.values()].map(e => ({ model: e.model / e.n, benchmark: e.benchmark / e.n, y: e.y }));
  const model: ProbSample[] = clustered.map(e => ({ p: e.model, y: e.y }));
  const diffs = clustered.map(e => brier(e.model, e.y) - brier(e.benchmark, e.y));
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const brierModel = mean(clustered.map(e => brier(e.model, e.y)));
  const brierMarket = mean(clustered.map(e => brier(e.benchmark, e.y)));
  const brierDiffHigh = diffs.length ? percentile(bootstrapMeans(diffs, rules.bootstraps, rng), 0.95) : 0;
  const ece = expectedCalibrationError(model);

  const perMarket = (rows: TradeObs[]) => {
    const m = new Map<string, number>();
    for (const t of rows) if (Number.isFinite(t.pnlUsd)) m.set(t.market, (m.get(t.market) ?? 0) + t.pnlUsd);
    return [...m.values()];
  };
  const closedTrades = trades.filter(t => t.closed);
  const closedByMarket = perMarket(closedTrades);
  const allByMarket = perMarket(trades);
  const pnlLow = closedByMarket.length ? percentile(bootstrapMeans(closedByMarket, rules.bootstraps, rng), 0.05) : 0;
  const pnlLowWithOpen = allByMarket.length ? percentile(bootstrapMeans(allByMarket, rules.bootstraps, rng), 0.05) : 0;

  const reasons: string[] = [];
  if (clustered.length < rules.minResolved) reasons.push(`${clustered.length}/${rules.minResolved} resolved markets (${valid.length} forecasts)`);
  if (!(brierModel < brierMarket)) reasons.push(`Brier ${brierModel.toFixed(4)} does not beat the market's ${brierMarket.toFixed(4)}`);
  else if (!(brierDiffHigh < 0)) reasons.push('Brier advantage over the market is not significant (95% bound includes zero)');
  if (ece > rules.maxEce) reasons.push(`ECE ${ece.toFixed(3)} > ${rules.maxEce}`);
  if (closedTrades.length < rules.minTrades) reasons.push(`${closedTrades.length}/${rules.minTrades} closed paper trades`);
  if (closedByMarket.length < rules.minTradedMarkets) reasons.push(`${closedByMarket.length}/${rules.minTradedMarkets} traded markets`);
  if (!(pnlLow > 0)) reasons.push('paper PnL 95% interval includes zero');
  if (!(pnlLowWithOpen > 0)) reasons.push('paper PnL including open positions: 95% interval includes zero');
  return {
    ready: reasons.length === 0,
    resolved: clustered.length,
    forecastRows: valid.length,
    brierModel,
    brierMarket,
    brierDiffHigh,
    ece,
    tradeCount: closedTrades.length,
    tradedMarkets: closedByMarket.length,
    meanPnl: mean(closedTrades.map(t => t.pnlUsd)),
    pnlLow,
    pnlLowWithOpen,
    reasons,
  };
}
