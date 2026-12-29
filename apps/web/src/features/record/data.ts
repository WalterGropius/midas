// What the Record page shows, computed from the subscribed rows and nothing
// else. The browser cannot import the engine, so the definitions of the results
// report (apps/engine/src/report.ts) are repeated here for its sections, and
// test/record.test.ts runs both on the same rows and fails when they disagree.
// The live gate itself is never repeated: it is @midas/core's evaluateReadiness,
// the function the engine calls.
import {
  calibrationChecks,
  DEFAULT_READINESS_RULES,
  evaluateReadiness,
  strategyRoom,
  utcDay,
  type ForecastObs,
  type ReadinessReport,
  type ReadinessRules,
  type TradeObs,
} from '@midas/core';
import type {
  BacktestRun,
  CalibrationSample,
  Decision,
  EquityLink,
  EquityOrder,
  EquitySignal,
  Market,
  Opportunity,
  PathBand,
  Position,
  Session,
  ShadowQuoteDay,
  TradeOrder,
} from '@midas/stdb-bindings/types';

/** 'result' = booked, or measured against what happened; 'estimate' = modelled, nobody earned it. */
export type NumberKind = 'result' | 'estimate';

type Rows<T> = readonly T[];

const micros = (t: { microsSinceUnixEpoch: bigint }) => t.microsSinceUnixEpoch;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : undefined);

function groupBy<T>(rows: Iterable<T>, key: (r: T) => string): [string, T[]][] {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const g = out.get(k);
    if (g) g.push(r);
    else out.set(k, [r]);
  }
  return [...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The JSON columns hold whatever a run or scan wrote; a broken one must not take the page down. */
export function parseDetail(json: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

// ───────────────────────────── the live gate ─────────────────────────────

/** Components the gate pairs: the probability traded on, and the price at that moment. */
export const GATE_MODEL = 'fair:resolution';
export const GATE_MARKET = 'market:resolution';
/** Only trades that act on a forecast say anything about the forecasts. */
const FORECAST_STRATEGIES = new Set(['reaction', 'value']);

/** The event behind a market, for rows written before they carried it themselves. */
export type EventOf = (conditionId: string) => string | undefined;
const unknownEvent: EventOf = () => undefined;

export function eventIndex(markets: Rows<Pick<Market, 'conditionId' | 'eventId'>>): EventOf {
  const m = new Map(markets.map(x => [x.conditionId, x.eventId]));
  return id => m.get(id);
}

const dayOf = (t: { microsSinceUnixEpoch: bigint }) => utcDay(Number(micros(t) / 1000n));

export function forecastObservations(samples: Rows<CalibrationSample>, eventOf: EventOf = unknownEvent): ForecastObs[] {
  const byRef = new Map<string, { model?: number; market?: number; y: number; event: string; day: number }>();
  for (const s of samples) {
    if (s.outcome === undefined || (s.component !== GATE_MODEL && s.component !== GATE_MARKET)) continue;
    const e = byRef.get(s.refId) ?? { y: s.outcome, event: s.eventId, day: dayOf(s.createdAt) };
    if (s.component === GATE_MODEL) e.model = s.prob;
    else e.market = s.prob;
    e.y = s.outcome;
    byRef.set(s.refId, e);
  }
  const out: ForecastObs[] = [];
  for (const [refId, e] of byRef) {
    if (e.model === undefined || e.market === undefined) continue;
    // refId is '<signalRef>|<conditionId>'
    const market = refId.slice(refId.indexOf('|') + 1);
    out.push({ market, event: e.event || eventOf(market), day: e.day, model: e.model, benchmark: e.market, y: e.y });
  }
  return out;
}

/** Unrealized PnL of an open position; its cost already holds the entry fees. */
const atMark = (p: Position) => p.shares * p.markPrice - p.costUsd;

const tradeObs = (p: Position, eventOf: EventOf = unknownEvent): TradeObs => ({
  market: p.conditionId,
  event: p.eventId || eventOf(p.conditionId),
  day: dayOf(p.openedAt),
  pnlUsd: p.closed ? p.realizedPnlUsd : p.realizedPnlUsd + atMark(p),
  closed: p.closed,
});

const gatePositions = (positions: Rows<Position>) => positions.filter(p => p.mode === 'paper' && FORECAST_STRATEGIES.has(p.strategy));

export interface Gate {
  report: ReadinessReport;
  rules: GateRule[];
  /** forecasts still waiting for their market to resolve */
  unresolved: number;
  closedPnlUsd: number;
  /** the same with open positions at their mark: the number to believe */
  totalPnlUsd: number;
  openPositions: number;
}

export interface GateRule {
  id: string;
  label: string;
  /** 'none' = nothing measured yet, whatever the formula returns for an empty sample */
  state: 'met' | 'unmet' | 'none';
  value: string;
  threshold: string;
  /** counting rules only: how far along, 0..1 */
  progress?: number;
  note?: string;
  /** measured on fewer markets than the gate asks for */
  provisional?: boolean;
}

const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(2)}`;

const CALIBRATION_LABELS = {
  bias: 'Calibration: YES happens as often as forecast',
  slope: 'Calibration: 80% means 80%, not 65%',
  error: 'Calibration error left after sampling noise',
} as const;
const CALIBRATION_NOTES = {
  bias: 'mean of outcome minus forecast, with its 90% interval',
  slope: 'slope of outcome on forecast in log-odds, with its 90% interval; below 1 is overconfident',
} as const;

/** One row per rule of evaluateReadiness, in its order. */
export function gateRules(r: ReadinessReport, rules: ReadinessRules = DEFAULT_READINESS_RULES): GateRule[] {
  const judged = (ok: boolean, measured: boolean) => (!measured ? 'none' : ok ? 'met' : 'unmet');
  const count = (id: string, label: string, n: number, min: number, note?: string): GateRule => ({
    id,
    label,
    state: n >= min ? 'met' : 'unmet',
    value: String(n),
    threshold: `at least ${min}`,
    progress: Math.min(1, n / min),
    note,
  });
  const forecasts = r.resolved > 0;
  const fewForecasts = forecasts && r.resolved < rules.minResolved ? `provisional: ${r.resolved} of ${rules.minResolved} markets` : undefined;
  const fewTrades = r.tradedMarkets < rules.minTradedMarkets ? `provisional: ${r.tradedMarkets} of ${rules.minTradedMarkets} markets` : undefined;
  const beats = r.brierModel < r.brierMarket;
  // with no trades at all, open or closed, both bounds are exactly 0
  const anyTrades = r.tradedMarkets > 0 || r.pnlLowWithOpen !== 0;
  // markets of one event or one day are not independent, so both are counted
  const spread = (id: string, label: string, events: number, days: number): GateRule => ({
    id,
    label,
    state: events >= rules.minEvents && days >= rules.minDays ? 'met' : 'unmet',
    value: `${events} events, ${days} days`,
    threshold: `at least ${rules.minEvents} events, ${rules.minDays} days`,
    progress: Math.min(1, events / rules.minEvents, days / rules.minDays),
  });
  const forecastClusters = `resampled over ${r.resolved} markets, ${r.forecastEvents} events and ${r.forecastDays} days; the widest counts`;
  const tradeClusters = `resampled over ${r.tradedMarkets} markets, ${r.tradedEvents} events and ${r.tradedDays} days; the lowest counts`;
  const also = (a: string | undefined, b: string) => (a ? `${a}; ${b}` : b);
  return [
    count('resolved', 'Resolved markets with a forecast', r.resolved, rules.minResolved, `${r.forecastRows} forecasts, one observation per market`),
    spread('forecast-spread', 'Events and days behind those forecasts', r.forecastEvents, r.forecastDays),
    {
      id: 'brier',
      label: 'Forecast error (Brier) below the market price’s',
      state: judged(beats, forecasts),
      value: forecasts ? r.brierModel.toFixed(4) : '—',
      threshold: forecasts ? `below ${r.brierMarket.toFixed(4)}` : 'below the market’s',
      note: fewForecasts,
      provisional: !!fewForecasts,
    },
    {
      id: 'brier-ci',
      label: 'Advantage over the market is not luck',
      state: judged(beats && r.brierDiffHigh < 0, forecasts),
      value: forecasts ? `${r.brierDiffHigh < 0 ? '−' : '+'}${Math.abs(r.brierDiffHigh).toFixed(4)}` : '—',
      threshold: '95% bound of the difference below 0',
      note: forecasts ? also(fewForecasts, forecastClusters) : undefined,
      provisional: !!fewForecasts,
    },
    ...calibrationChecks(r.calibration, rules.calibration).map(
      (c): GateRule => ({
        id: `calibration-${c.id}`,
        label: CALIBRATION_LABELS[c.id],
        // too little data for an interval is a refusal, not a pass
        state: judged(c.ok, forecasts),
        value: forecasts ? c.value : '—',
        threshold: c.threshold,
        note: also(fewForecasts, c.id === 'error' ? `for information, without the noise correction: ECE ${forecasts ? r.ece.toFixed(3) : '—'}` : CALIBRATION_NOTES[c.id]),
        provisional: !!fewForecasts,
      })
    ),
    count('trades', 'Closed paper trades', r.tradeCount, rules.minTrades, 'reaction and value only'),
    count('traded', 'Markets behind those trades', r.tradedMarkets, rules.minTradedMarkets),
    spread('trade-spread', 'Events and days behind those trades', r.tradedEvents, r.tradedDays),
    {
      id: 'pnl',
      label: 'Paper PnL per market, closed trades',
      state: judged(r.pnlLow > 0, r.tradedMarkets > 0),
      value: r.tradedMarkets > 0 ? usd(r.pnlLow) : '—',
      threshold: '5% bound of the mean above $0',
      note: r.tradedMarkets > 0 ? also(fewTrades, tradeClusters) : undefined,
      provisional: !!fewTrades,
    },
    {
      id: 'pnl-open',
      label: 'The same with open positions at their mark',
      state: judged(r.pnlLowWithOpen > 0, anyTrades),
      value: anyTrades ? usd(r.pnlLowWithOpen) : '—',
      threshold: '5% bound of the mean above $0',
      note: anyTrades ? fewTrades : undefined,
      provisional: !!fewTrades,
    },
  ];
}

export function liveGate(samples: Rows<CalibrationSample>, positions: Rows<Position>, eventOf: EventOf = unknownEvent): Gate {
  const mine = gatePositions(positions);
  const report = evaluateReadiness(forecastObservations(samples, eventOf), mine.map(p => tradeObs(p, eventOf)));
  return {
    report,
    rules: gateRules(report),
    unresolved: samples.filter(s => s.component === GATE_MODEL && s.outcome === undefined).length,
    closedPnlUsd: sum(mine.filter(p => p.closed).map(p => p.realizedPnlUsd)),
    totalPnlUsd: sum(mine.map(p => tradeObs(p).pnlUsd)),
    openPositions: mine.filter(p => !p.closed).length,
  };
}

// ─────────────────────────── record by strategy ───────────────────────────

export interface StrategyRow {
  mode: string;
  strategy: string;
  closed: number;
  wins: number;
  realizedUsd: number;
  open: number;
  unrealizedUsd: number;
  markets: number;
  /**
   * 5% bound of the mean PnL per market with open positions marked, from the
   * gate's own bootstrap. Absent below the gate's minimum of markets, events
   * and days: resampling three of them gives a narrow and meaningless interval.
   */
  pnlLowPerMarket?: number;
}

export function strategyRows(positions: Rows<Position>, eventOf: EventOf = unknownEvent): StrategyRow[] {
  return groupBy(positions, p => `${p.mode}\n${p.strategy}`).map(([, ps]) => {
    const closed = ps.filter(p => p.closed);
    const open = ps.filter(p => !p.closed);
    const markets = new Set(ps.map(p => p.conditionId)).size;
    const obs = ps.map(p => tradeObs(p, eventOf));
    const { minTradedMarkets, minEvents, minDays } = DEFAULT_READINESS_RULES;
    const enough = markets >= minTradedMarkets && new Set(obs.map(o => o.event || o.market)).size >= minEvents && new Set(obs.map(o => o.day)).size >= minDays;
    return {
      mode: ps[0].mode,
      strategy: ps[0].strategy,
      closed: closed.length,
      wins: closed.filter(p => p.realizedPnlUsd > 0).length,
      // includes what open positions have already sold
      realizedUsd: sum(ps.map(p => p.realizedPnlUsd)),
      open: open.length,
      unrealizedUsd: sum(open.map(atMark)),
      markets,
      pnlLowPerMarket: enough ? evaluateReadiness([], obs).pnlLowWithOpen : undefined,
    };
  });
}

export interface BudgetRow {
  sessionId: bigint;
  session: string;
  mode: string;
  strategy: string;
  /** open positions plus resting buys, as the engine counts them against the cap */
  committedUsd: number;
  /** absent = this session gives the strategy no cap of its own */
  capPct?: number;
  capUsd?: number;
  roomUsd?: number;
  realizedUsd: number;
  unrealizedUsd: number;
}

/** Capital at work per session and strategy against session.strategyCaps. Archived sessions are left out. */
export function budgetRows(sessions: Rows<Session>, positions: Rows<Position>, orders: Rows<TradeOrder>): BudgetRow[] {
  const out: BudgetRow[] = [];
  const positionsOf = new Map(groupBy(positions, p => p.sessionId.toString()));
  const ordersOf = new Map(groupBy(orders, o => o.sessionId.toString()));
  for (const s of [...sessions].filter(x => x.status !== 'archived').sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const mine = positionsOf.get(s.id.toString()) ?? [];
    const committed: Record<string, number> = {};
    const add = (k: string, v: number) => (committed[k] = (committed[k] ?? 0) + v);
    // the larger of cost and mark: neither a paper gain nor a loss frees budget
    for (const p of mine) if (!p.closed) add(p.strategy, Math.max(p.costUsd, p.shares * p.markPrice));
    for (const o of ordersOf.get(s.id.toString()) ?? []) {
      if (o.status === 'open' && o.side === 'BUY') add(o.strategy, Math.max(0, o.size - o.filledSize) * o.price);
    }
    const names = new Set([...s.strategyCaps.map(c => c.strategy), ...mine.map(p => p.strategy), ...Object.keys(committed)]);
    for (const strategy of [...names].sort()) {
      const caps = s.strategyCaps.filter(c => c.strategy === strategy).map(c => c.maxPct);
      const capPct = caps.length ? Math.min(...caps) : undefined;
      const ps = mine.filter(p => p.strategy === strategy);
      out.push({
        sessionId: s.id,
        session: s.name,
        mode: s.mode,
        strategy,
        committedUsd: committed[strategy] ?? 0,
        capPct,
        capUsd: capPct === undefined ? undefined : capPct * s.equityUsd,
        roomUsd: capPct === undefined ? undefined : strategyRoom({ caps: s.strategyCaps, bankrollUsd: s.equityUsd, openByStrategy: committed, strategy }),
        realizedUsd: sum(ps.map(p => p.realizedPnlUsd)),
        unrealizedUsd: sum(ps.filter(p => !p.closed).map(atMark)),
      });
    }
  }
  return out;
}

export interface VerdictRow {
  strategy: string;
  approved: number;
  rejected: number;
}

export interface DecisionSummary {
  byStrategy: VerdictRow[];
  /** why decisions were rejected, most frequent first; one decision may list several */
  reasons: { reason: string; decisions: number }[];
  rejected: number;
}

/** Reasons are sentences with numbers in them; the same gate must count as one. */
export function reasonKey(reason: string): string {
  return reason.replace(/[-−+±]?\$?\d+(?:[.,]\d+)*/g, '#').trim();
}

export function decisionSummary(decisions: Rows<Decision>): DecisionSummary {
  const counts = new Map<string, number>();
  const rejected = decisions.filter(d => d.verdict !== 'approved');
  for (const d of rejected) for (const k of new Set(d.reasons.map(reasonKey))) counts.set(k, (counts.get(k) ?? 0) + 1);
  return {
    byStrategy: groupBy(decisions, d => d.strategy).map(([strategy, ds]) => {
      const approved = ds.filter(d => d.verdict === 'approved').length;
      return { strategy, approved, rejected: ds.length - approved };
    }),
    reasons: [...counts].map(([reason, n]) => ({ reason, decisions: n })).sort((a, b) => b.decisions - a.decisions || (a.reason < b.reason ? -1 : 1)),
    rejected: rejected.length,
  };
}

// ──────────────────────── opportunities: estimates ────────────────────────

export interface RewardRow {
  key: string;
  title: string;
  usdPerDay: number;
  lowUsd?: number;
  highUsd?: number;
  poolUsdPerDay?: number;
  capitalUsd: number;
  ok: boolean;
  reasons: string[];
}

export interface CarryRow {
  key: string;
  title: string;
  annualYield: number;
  price?: number;
  days?: number;
  breakEvenProb?: number;
  ok: boolean;
  reasons: string[];
}

export function opportunityRows(opps: Rows<Opportunity>): { rewards: RewardRow[]; carry: CarryRow[] } {
  const sorted = [...opps].sort((a, b) => b.score - a.score);
  return {
    rewards: sorted
      .filter(o => o.kind === 'reward')
      .map(o => {
        const d = parseDetail(o.detail);
        return {
          key: o.key,
          title: o.title,
          usdPerDay: o.score,
          lowUsd: num(d.perDayLowUsd),
          highUsd: num(d.perDayHighUsd),
          poolUsdPerDay: num(d.poolUsdPerDay),
          capitalUsd: o.capitalUsd,
          ok: o.ok,
          reasons: o.reasons,
        };
      }),
    carry: sorted
      .filter(o => o.kind === 'carry')
      .sort((a, b) => Number(b.ok) - Number(a.ok))
      .map(o => {
        const d = parseDetail(o.detail);
        return { key: o.key, title: o.title, annualYield: o.score, price: num(d.price), days: num(d.days), breakEvenProb: num(d.breakEvenProb), ok: o.ok, reasons: o.reasons };
      }),
  };
}

export interface ShadowRow {
  policy: string;
  netUsd: number;
  rewardUsd: number;
  fillPnlUsd: number;
  inventoryMarkUsd: number;
  /** explains the net; never part of it */
  markoutUsd: number;
  marketDays: number;
  days: number;
}

export function shadowRows(days: Rows<ShadowQuoteDay>): ShadowRow[] {
  return groupBy(days, d => d.policy).map(([policy, ds]) => {
    const rewardUsd = sum(ds.map(d => d.rewardUsd));
    const fillPnlUsd = sum(ds.map(d => d.fillPnlUsd));
    // the mark is a level, not a flow: only a market's last day counts
    const last = groupBy(ds, d => d.conditionId).map(([, xs]) => xs.reduce((a, b) => (b.utcDay > a.utcDay ? b : a)));
    const inventoryMarkUsd = sum(last.map(d => d.inventoryMarkUsd));
    return {
      policy,
      netUsd: rewardUsd + fillPnlUsd + inventoryMarkUsd,
      rewardUsd,
      fillPnlUsd,
      inventoryMarkUsd,
      markoutUsd: sum(ds.map(d => d.markoutUsd)),
      // time in the book, not rows: one hour on 8 markets is a third of a market-day
      marketDays: sum(ds.map(d => d.minutesQuoted)) / 1440,
      days: new Set(ds.map(d => d.utcDay)).size,
    };
  });
}

// ──────────────────────────────── equities ────────────────────────────────

export interface EquityRow {
  strategy: string;
  recorded: number;
  actionable: number;
  scored: number;
  meanReturn?: number;
  meanExcess?: number;
  positiveShare?: number;
}

export function equityRows(signals: Rows<EquitySignal>): EquityRow[] {
  return ['supply', 'ipo'].map(strategy => {
    const mine = signals.filter(s => s.strategy === strategy);
    const acted = mine.filter(s => s.direction !== 0);
    const scored = acted.filter(s => s.realizedReturn !== undefined);
    const returns = scored.map(s => s.realizedReturn!);
    return {
      strategy,
      recorded: mine.length,
      actionable: acted.length,
      scored: returns.length,
      meanReturn: mean(returns),
      meanExcess: mean(scored.map(s => s.excessReturn).filter((x): x is number => x !== undefined)),
      positiveShare: mean(returns.map(x => (x > 0 ? 1 : 0))),
    };
  });
}

/** Newest first; 'open' waits for its horizon, 'blocked' was recorded but a rule refused it. */
export function equitySignalLists(signals: Rows<EquitySignal>) {
  const newest = [...signals].sort((a, b) => (micros(a.createdAt) < micros(b.createdAt) ? 1 : -1));
  const scored = newest.filter(s => s.realizedReturn !== undefined);
  const waiting = newest.filter(s => s.realizedReturn === undefined);
  return { open: waiting.filter(s => s.direction !== 0), blocked: waiting.filter(s => s.direction === 0), scored };
}

export interface EquityTripRow {
  mode: string;
  strategy: string;
  roundTrips: number;
  wins: number;
  realizedUsd: number;
  open: number;
  openCostUsd: number;
}

export function equityTripRows(orders: Rows<EquityOrder>, signals: Rows<EquitySignal>): EquityTripRow[] {
  const strategyOf = new Map(signals.map(s => [s.ref, s.strategy]));
  const trips = groupBy(orders, o => `${o.mode}\n${o.signalRef}`).map(([, os]) => {
    const buys = os.filter(o => o.side === 'BUY' && o.filledQty > 0);
    const sells = os.filter(o => o.side === 'SELL' && o.filledQty > 0);
    const bought = sum(buys.map(o => o.filledQty));
    const sold = Math.min(bought, sum(sells.map(o => o.filledQty)));
    const cost = sum(buys.map(o => o.filledQty * o.filledAvgPrice + o.feeUsd));
    const proceeds = sum(sells.map(o => o.filledQty * o.filledAvgPrice - o.feeUsd));
    const soldShare = bought > 0 ? sold / bought : 0;
    return {
      mode: os[0].mode,
      strategy: strategyOf.get(os[0].signalRef) ?? 'unknown',
      bought,
      closed: bought > 0 && bought - sold <= 1e-6,
      realized: proceeds - cost * soldShare,
      openCost: cost * (1 - soldShare),
    };
  });
  return groupBy(trips, t => `${t.mode}\n${t.strategy}`).map(([, ts]) => {
    const closed = ts.filter(t => t.closed);
    const open = ts.filter(t => t.bought > 0 && !t.closed);
    return {
      mode: ts[0].mode,
      strategy: ts[0].strategy,
      roundTrips: closed.length,
      wins: closed.filter(t => t.realized > 0).length,
      realizedUsd: sum(ts.map(t => t.realized)),
      open: open.length,
      openCostUsd: sum(open.map(t => t.openCost)),
    };
  });
}

/** Matched links first by revenue share, then the names still without a ticker. */
export function sortLinks(links: Rows<EquityLink>): EquityLink[] {
  return [...links].sort((a, b) => Number(!!b.customer) - Number(!!a.customer) || (b.revenueShare ?? -1) - (a.revenueShare ?? -1) || (a.key < b.key ? -1 : 1));
}

// ──────────────────────────────── evidence ────────────────────────────────

/** Newest first. An older run stays visible, so a good one cannot quietly replace a bad one. */
export function backtestRows(runs: Rows<BacktestRun>): BacktestRun[] {
  return [...runs].sort((a, b) => (a.strategy < b.strategy ? -1 : a.strategy > b.strategy ? 1 : micros(a.createdAt) < micros(b.createdAt) ? 1 : -1));
}

export interface BandRow {
  model: string;
  horizonMin: number;
  scored: number;
  markets: number;
  /** share of realized prices inside the 10–90% band; 0.8 is right */
  coverage: number;
  meanWidth: number;
  waiting: number;
}

export function bandRows(bands: Rows<PathBand>): BandRow[] {
  return groupBy(bands, b => `${b.model}\n${String(b.horizonMin).padStart(8, '0')}`).flatMap(([, bs]) => {
    const scored = bs.filter(b => b.realized !== undefined);
    if (scored.length === 0) return [];
    return {
      model: bs[0].model,
      horizonMin: bs[0].horizonMin,
      scored: scored.length,
      markets: new Set(scored.map(b => b.conditionId)).size,
      coverage: scored.filter(b => b.realized! >= b.q10 && b.realized! <= b.q90).length / scored.length,
      meanWidth: mean(scored.map(b => b.q90 - b.q10))!,
      waiting: bs.length - scored.length,
    };
  });
}
