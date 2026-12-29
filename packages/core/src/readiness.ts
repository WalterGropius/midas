// The statistics behind the live-trading readiness gate.
//
// Forecasts on one market share one outcome and trades on one market share
// one price path, so everything collapses to one observation per market.
// Markets of one event settle together and markets of one day move on the
// same news, so whole events and whole days are resampled too, and the widest
// interval is the one that counts. A track record that rests on a handful of
// events cannot pass however many markets or signals it holds.
import { calibrationEvidence, type CalibrationEvidence, type CalibrationRules, DEFAULT_CALIBRATION_RULES } from './calibtest';
import { eventDayBootstrap, MIN_DAYS, type EventDayInterval } from './cluster';
import { brier, expectedCalibrationError, mean } from './prob';

export interface ForecastObs {
  /** the market the forecast was about */
  market: string;
  /** the venue's event; absent or '' = the market stands alone */
  event?: string;
  /** UTC day number of the forecast; absent = unknown, and an unknown day counts as none */
  day?: number;
  /** the probability the system would trade on */
  model: number;
  /** the market price at the moment that probability was produced */
  benchmark: number;
  /** resolution: 1 / 0 (or fractional) */
  y: number;
}

export interface TradeObs {
  market: string;
  event?: string;
  /** UTC day number the position was opened */
  day?: number;
  /** realized PnL net of entry and exit fees, plus unrealized PnL for open positions */
  pnlUsd: number;
  closed: boolean;
}

export interface ReadinessRules {
  /** distinct resolved markets */
  minResolved: number;
  /** closed trades */
  minTrades: number;
  /** distinct markets behind those trades */
  minTradedMarkets: number;
  /** distinct events, asked of the forecasts and of the trades: fewer cannot carry an interval */
  minEvents: number;
  /** distinct UTC days, likewise */
  minDays: number;
  calibration: CalibrationRules;
  bootstraps: number;
}

export const DEFAULT_READINESS_RULES: ReadinessRules = {
  minResolved: 300,
  minTrades: 50,
  minTradedMarkets: 20,
  minEvents: 20,
  minDays: MIN_DAYS,
  calibration: DEFAULT_CALIBRATION_RULES,
  bootstraps: 2000,
};

export interface ReadinessReport {
  ready: boolean;
  /** distinct resolved markets with a paired forecast and benchmark */
  resolved: number;
  /** distinct events and UTC days those markets come from */
  forecastEvents: number;
  forecastDays: number;
  /** raw forecast rows before clustering */
  forecastRows: number;
  brierModel: number;
  brierMarket: number;
  /** 95th percentile of (model Brier − market Brier), the highest of resampling markets, events and days; must be below 0 */
  brierDiffHigh: number;
  /** is a stated probability close to the true one, and how sure is that */
  calibration: CalibrationEvidence;
  /** raw binned calibration error, for information: a perfect forecaster shows about 0.06 on 300 markets */
  ece: number;
  tradeCount: number;
  tradedMarkets: number;
  tradedEvents: number;
  tradedDays: number;
  meanPnl: number;
  /** 5th percentile of mean PnL per market, closed trades only; the lowest of resampling markets, events and days */
  pnlLow: number;
  /** the same with open positions marked to market */
  pnlLowWithOpen: number;
  reasons: string[];
}

const UNKNOWN_DAY = -1;

/** One row per market: what its rows add up to, its event, and the first day it was acted on. */
function perMarket<T extends { market: string; event?: string; day?: number }>(rows: T[]): { market: string; event: string; day: number; rows: T[] }[] {
  const by = new Map<string, { market: string; event: string; day: number; rows: T[] }>();
  for (const r of rows) {
    const day = r.day ?? UNKNOWN_DAY;
    const m = by.get(r.market);
    if (!m) by.set(r.market, { market: r.market, event: r.event || r.market, day, rows: [r] });
    else {
      m.rows.push(r);
      m.day = Math.min(m.day, day);
    }
  }
  return [...by.values()];
}

const signed = (x: number, digits: number) => `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(digits)}`;

export interface CalibrationCheck {
  id: 'bias' | 'slope' | 'error';
  ok: boolean;
  /** false = the data cannot give an interval yet */
  measured: boolean;
  value: string;
  threshold: string;
}

/** The three calibration rules, in words both the gate's reasons and the Record page use. */
export function calibrationChecks(c: CalibrationEvidence, r: CalibrationRules): CalibrationCheck[] {
  const finite = (b: { low: number; high: number }) => Number.isFinite(b.low) && Number.isFinite(b.high);
  const pts = (x: number) => signed(100 * x, 1);
  return [
    {
      id: 'bias',
      ok: c.bias.low > -r.maxBias && c.bias.high < r.maxBias,
      measured: finite(c.bias),
      value: finite(c.bias) ? `${pts(c.bias.value)} points [${pts(c.bias.low)}, ${pts(c.bias.high)}]` : 'no interval yet',
      threshold: `whole interval within ±${(100 * r.maxBias).toFixed(1)} points`,
    },
    {
      id: 'slope',
      ok: c.slope.low > r.minSlope && c.slope.high < r.maxSlope,
      measured: finite(c.slope),
      value: finite(c.slope) ? `${c.slope.value.toFixed(2)} [${c.slope.low.toFixed(2)}, ${c.slope.high.toFixed(2)}]` : 'no interval yet',
      threshold: `whole interval within ${r.minSlope} to ${r.maxSlope}`,
    },
    { id: 'error', ok: c.error <= r.maxError, measured: finite(c.bias), value: c.error.toFixed(3), threshold: `at most ${r.maxError}` },
  ];
}

const CHECK_NAMES: Record<CalibrationCheck['id'], string> = { bias: 'calibration bias', slope: 'calibration slope', error: 'calibration error beyond noise' };

export function evaluateReadiness(forecasts: ForecastObs[], trades: TradeObs[], rules: ReadinessRules = DEFAULT_READINESS_RULES, seed = 42): ReadinessReport {
  const valid = forecasts.filter(f => [f.model, f.benchmark, f.y].every(Number.isFinite));
  // one observation per market: the average forecast against the average price
  const markets = perMarket(valid).map(m => ({ ...m, model: mean(m.rows.map(f => f.model)), benchmark: mean(m.rows.map(f => f.benchmark)), y: m.rows[0].y }));
  const options = { resamples: rules.bootstraps, confidence: 0.9, seed }; // 5% beyond each end
  const knownDays = (i: EventDayInterval, rows: { day: number }[]) => i.days - (rows.some(r => r.day === UNKNOWN_DAY) ? 1 : 0);

  const diff = eventDayBootstrap(markets.map(m => ({ ...m, value: brier(m.model, m.y) - brier(m.benchmark, m.y) })), options);
  const forecastDays = knownDays(diff, markets);
  const brierModel = mean(markets.map(m => brier(m.model, m.y)));
  const brierMarket = mean(markets.map(m => brier(m.benchmark, m.y)));
  const calibration = calibrationEvidence(markets.map(m => ({ p: m.model, y: m.y, market: m.market, event: m.event, day: m.day })));
  const ece = expectedCalibrationError(markets.map(m => ({ p: m.model, y: m.y })));

  const pnl = (rows: TradeObs[]) => {
    const by = perMarket(rows.filter(t => Number.isFinite(t.pnlUsd))).map(m => ({ ...m, value: m.rows.reduce((s, t) => s + t.pnlUsd, 0) }));
    const i = eventDayBootstrap(by, options);
    return { ...i, days: knownDays(i, by) };
  };
  const closedTrades = trades.filter(t => t.closed);
  const closed = pnl(closedTrades);
  const all = pnl(trades);

  const reasons: string[] = [];
  const spread = (what: string, events: number, days: number) => {
    if (events < rules.minEvents || days < rules.minDays) reasons.push(`${what} from ${events}/${rules.minEvents} events and ${days}/${rules.minDays} days`);
  };
  if (markets.length < rules.minResolved) reasons.push(`${markets.length}/${rules.minResolved} resolved markets (${valid.length} forecasts)`);
  spread('forecasts', diff.events, forecastDays);
  if (!(brierModel < brierMarket)) reasons.push(`Brier ${brierModel.toFixed(4)} does not beat the market's ${brierMarket.toFixed(4)}`);
  else if (!(diff.high < 0)) reasons.push('Brier advantage over the market is not significant (95% bound includes zero)');
  for (const c of calibrationChecks(calibration, rules.calibration)) if (!c.ok) reasons.push(`${CHECK_NAMES[c.id]} ${c.value}, needs ${c.threshold}`);
  if (closedTrades.length < rules.minTrades) reasons.push(`${closedTrades.length}/${rules.minTrades} closed paper trades`);
  if (closed.markets < rules.minTradedMarkets) reasons.push(`${closed.markets}/${rules.minTradedMarkets} traded markets`);
  spread('closed trades', closed.events, closed.days);
  if (!(closed.low > 0)) reasons.push('paper PnL 95% interval includes zero');
  if (!(all.low > 0)) reasons.push('paper PnL including open positions: 95% interval includes zero');
  return {
    ready: reasons.length === 0,
    resolved: markets.length,
    forecastEvents: diff.events,
    forecastDays,
    forecastRows: valid.length,
    brierModel,
    brierMarket,
    brierDiffHigh: diff.high,
    calibration,
    ece,
    tradeCount: closedTrades.length,
    tradedMarkets: closed.markets,
    tradedEvents: closed.events,
    tradedDays: closed.days,
    meanPnl: mean(closedTrades.map(t => t.pnlUsd)),
    pnlLow: closed.low,
    pnlLowWithOpen: all.low,
    reasons,
  };
}
