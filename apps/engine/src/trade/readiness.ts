// Live-trading readiness: the research-backed gate between paper and money.
// Real orders stay refused until the paper track record shows the system
// beats the market price on resolved questions, is calibrated, and made money
// after fees with a bootstrap interval above zero. The statistics (one
// observation per market, resampling whole markets, events and days) live in
// @midas/core.
import { DEFAULT_READINESS_RULES, evaluateReadiness, utcDay, type ForecastObs, type ReadinessReport, type TradeObs } from '@midas/core';
import type { Conn } from '../stdb';
import { msFromTs } from '../util/time';
import { ARB } from './account';

export type Readiness = ReadinessReport;

export const READINESS_RULES = DEFAULT_READINESS_RULES;

/** The probability the system trades on, and the market price when it was produced. */
export const READINESS_MODEL = 'fair:resolution';
export const READINESS_MARKET = 'market:resolution';

/** Strategies whose trades say whether the forecasts are good. */
const FORECAST_STRATEGIES = new Set(['reaction', 'value']);

let cache: { at: number; r: Readiness } | undefined;

/** refId is `<signalRef>|<conditionId>` */
const marketOf = (refId: string) => refId.slice(refId.indexOf('|') + 1);

export function readiness(conn: Conn): Readiness {
  if (cache && Date.now() - cache.at < 5 * 60_000) return cache.r;
  // rows written before they carried an event take it from the market
  const events = new Map([...conn.db.market.iter()].map(m => [m.conditionId, m.eventId]));
  const eventOf = (stamped: string, conditionId: string) => stamped || events.get(conditionId);
  const byRef = new Map<string, { model?: number; market?: number; y?: number; event: string; day: number }>();
  for (const s of conn.db.calibrationSample.iter()) {
    if (s.outcome === undefined) continue;
    if (s.component !== READINESS_MODEL && s.component !== READINESS_MARKET) continue;
    const e = byRef.get(s.refId) ?? { event: s.eventId, day: utcDay(msFromTs(s.createdAt)) };
    if (s.component === READINESS_MODEL) e.model = s.prob;
    else e.market = s.prob;
    e.y = s.outcome;
    byRef.set(s.refId, e);
  }
  const forecasts: ForecastObs[] = [];
  for (const [refId, e] of byRef) {
    if (e.model === undefined || e.market === undefined || e.y === undefined) continue;
    const market = marketOf(refId);
    forecasts.push({ market, event: eventOf(e.event, market), day: e.day, model: e.model, benchmark: e.market, y: e.y });
  }

  // Paper positions opened by the forecast strategies. Basket legs, market
  // making and carry are left out: their profit says nothing about whether
  // the forecasts are good. Open positions count at their mark, so a record
  // cannot pass by closing winners and holding losers.
  const trades: TradeObs[] = [];
  for (const p of conn.db.position.iter()) {
    if (p.mode !== 'paper' || p.strategy === ARB || !FORECAST_STRATEGIES.has(p.strategy)) continue;
    trades.push({
      market: p.conditionId,
      event: eventOf(p.eventId, p.conditionId),
      day: utcDay(msFromTs(p.openedAt)),
      pnlUsd: p.closed ? p.realizedPnlUsd : p.realizedPnlUsd + (p.shares * p.markPrice - p.costUsd),
      closed: p.closed,
    });
  }
  const r = evaluateReadiness(forecasts, trades, READINESS_RULES);
  cache = { at: Date.now(), r };
  return r;
}
