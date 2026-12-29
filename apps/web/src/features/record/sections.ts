// Rows for the report sections whose definitions live in @midas/core
// (apps/engine/src/report/*.ts is the other caller). This file only fits the
// subscribed rows to those functions; test/record.test.ts checks that page and
// report show the same rows under the same kind.
import {
  adaptiveBandRows,
  carryVerifyReport,
  confirmReportRows,
  decisionCases,
  evidenceObs,
  evidenceRows,
  executionRows,
  gateAttribution,
  heldBidRows,
  latestExperiment,
  OPTIONS_IMPLIED,
  optionsReport,
  optionsSummaries,
  poolCases,
  poolingTable,
  premiumForwardRows,
  reconcileDays,
  restingConditions,
  restingShadow,
  scoredBands,
  trialFamilies,
  violationReport,
  wasResting,
  type AdaptiveBandRow,
  type Bar,
  type CarryVerifyReport,
  type ConfirmReportRow,
  type EvidenceRow,
  type ExecutionRow,
  type GateRow,
  type OptionsReport,
  type PoolingRow,
  type PremiumForwardRow,
  type QuotePolicyResult,
  type ReadinessReport,
  type RestingCondition,
  type ScanWindow,
  type SourceExperiment,
  type TrialFamilyRow,
  type ViolationReport,
} from '@midas/core';
import type {
  AgentForecast,
  BandScale,
  CalibrationSample,
  ConfirmWeight,
  Decision,
  DecisionScore,
  FittedParam,
  Market,
  PathBand,
  Position,
  PriceBar,
  ReconcileDay,
  ShadowCandidate,
  ShadowQuote,
  ShadowQuoteDay,
  Signal,
  StrategyTrial,
  TradeOrder,
  VenueFill,
} from '@midas/stdb-bindings/types';
import { parseDetail, reasonKey, type EventOf, type NumberKind } from './data';

type Rows<T> = readonly T[];

/** By the report's section ids. */
export const SECTION_KIND = {
  confirmations: 'result',
  reflexTrades: 'result',
  execution: 'result',
  exits: 'result',
  funnel: 'result',
  gates: 'estimate',
  pooling: 'result',
  swarmCost: 'result',
  evidence: 'result',
  trials: 'estimate',
  resting: 'result',
  adaptiveBand: 'result',
  carryVerified: 'result',
  violations: 'estimate',
  optionsImplied: 'result',
  premium: 'estimate',
  'held-bid': 'estimate',
} as const satisfies Record<string, NumberKind>;

const ms = (t: { microsSinceUnixEpoch: bigint }) => Number(t.microsSinceUnixEpoch / 1000n);

// ───────────────────────────── decisions ─────────────────────────────

export interface RefusalRow {
  /** a reason code, or the wording on rows from before the codes */
  reason: string;
  coded: boolean;
  cases: number;
}

/** Why cases ended without a trade, most frequent first. A case that was looked at again counts once, under its last verdict. */
export function refusalReasons(decisions: Rows<Decision>): { rows: RefusalRow[]; refused: number } {
  const refused = decisionCases(decisions).map(c => c[c.length - 1]).filter(d => d.verdict !== 'approved');
  const out = new Map<string, RefusalRow>();
  for (const d of refused) {
    const coded = d.status !== '';
    for (const reason of new Set(coded ? d.codes : d.reasons.map(reasonKey))) {
      const key = `${coded}\n${reason}`;
      const row = out.get(key) ?? { reason, coded, cases: 0 };
      row.cases++;
      out.set(key, row);
    }
  }
  return { rows: [...out.values()].sort((a, b) => b.cases - a.cases || (a.reason < b.reason ? -1 : 1)), refused: refused.length };
}

export function gateRows(decisions: Rows<Decision>, scores: Rows<DecisionScore>, markets: Rows<Market>): GateRow[] {
  const eventOf = new Map(markets.map(m => [m.conditionId, m.eventId]));
  return gateAttribution(decisions, scores, id => eventOf.get(id));
}

export function confirmRows(weights: Rows<ConfirmWeight>): ConfirmReportRow[] {
  return confirmReportRows(weights.map(w => ({ ...w, pairs: parseDetail(w.pairs) as Record<string, number> })));
}

// ───────────────────────────── execution ─────────────────────────────

/** Minute prices are the biggest table there is, so only those around this many resting fills are fetched. */
export const MAX_RESTING_FILLS = 100;
/** the longest markout, in minutes */
const LONG_MARKOUT_MIN = 60;

export interface BarWindow {
  conditionId: string;
  fromMs: number;
  toMs: number;
}

/** Where the minute prices that judge the resting fills can lie, newest orders first. */
export function barWindows(orders: Rows<TradeOrder>): BarWindow[] {
  return orders
    .filter(o => o.filledSize > 0 && wasResting(o))
    .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))
    .map(o => ({ conditionId: o.conditionId, fromMs: ms(o.createdAt), toMs: ms(o.updatedAt) + LONG_MARKOUT_MIN * 60_000 }));
}

export function executionTable(d: { orders: Rows<TradeOrder>; positions: Rows<Position>; venueFills: Rows<VenueFill>; bars: Rows<PriceBar>; nowMs: number }): ExecutionRow[] {
  const bars = new Map<string, Bar[]>();
  for (const b of d.bars) {
    const list = bars.get(b.conditionId) ?? [];
    list.push({ tsMs: ms(b.ts), close: b.close });
    bars.set(b.conditionId, list);
  }
  for (const list of bars.values()) list.sort((x, y) => x.tsMs - y.tsMs);
  return executionRows({ ...d, barsOf: id => bars.get(id) ?? [] });
}

// ───────────────────────────── forecasts ─────────────────────────────

/** The engine's defaults for MIDAS_TRIM and MIDAS_EXTREMIZE. The browser cannot see an engine that was set differently. */
const POOL_SETTINGS = { trim: 0.1, defaultSlope: 1.5 };

export function poolingRows(samples: Rows<CalibrationSample>, signals: Rows<Signal>, forecasts: Rows<AgentForecast>): PoolingRow[] {
  return poolingTable(poolCases({ samples, signals, forecasts }), POOL_SETTINGS);
}

export function searchSourceRows(signals: Rows<Signal>, samples: Rows<CalibrationSample>, params: Rows<FittedParam>, nowMs: number): { experiment?: SourceExperiment; rows: EvidenceRow[] } {
  const experiment = latestExperiment(params);
  return { experiment, rows: evidenceRows(evidenceObs(signals, samples), experiment, nowMs) };
}

export const trialRows = (trials: Rows<StrategyTrial>): TrialFamilyRow[] => trialFamilies(trials);

export function adaptiveBand(bands: Rows<PathBand>, scales: Rows<BandScale>, eventOf: EventOf): AdaptiveBandRow | undefined {
  return adaptiveBandRows(scoredBands(bands, eventOf), scales)[0];
}

// ───────────────────────── live resting orders ─────────────────────────

export interface RestingRows {
  readiness: ReadinessReport;
  days: Rows<ReconcileDay>;
  venueFills: Rows<VenueFill>;
  shadowDays: Rows<ShadowQuoteDay>;
  shadowQuotes: Rows<ShadowQuote>;
  eventOf: EventOf;
  nowMs: number;
}

/** What the ledger can answer. The owner's switch lives in the engine's environment and is not in it. */
export function restingRows(d: RestingRows): RestingCondition[] {
  return restingConditions({
    readiness: d.readiness,
    reconcile: reconcileDays(d.days, d.venueFills),
    shadow: restingShadow([...d.shadowDays], d.shadowQuotes, d.eventOf),
    utcDay: Math.floor(d.nowMs / 86_400_000),
  });
}

// ───────────────────────────── shadow tests ─────────────────────────────

export function carryShadow(candidates: Rows<ShadowCandidate>, nowMs: number): CarryVerifyReport | undefined {
  const rows = candidates.filter(c => c.kind === 'carry');
  return rows.length ? carryVerifyReport(rows, nowMs) : undefined;
}

/** Undefined until the first scan; the window row keeps when it began and how often it ran. */
export function violationShadow(candidates: Rows<ShadowCandidate>, params: Rows<FittedParam>): ViolationReport | undefined {
  const row = params.find(p => p.kind === 'scan-window');
  const window = row && (parseDetail(row.value) as Partial<ScanWindow>);
  return window?.scans === undefined ? undefined : violationReport(candidates, window as ScanWindow);
}

export function optionsShadow(params: Rows<FittedParam>, nowMs: number): OptionsReport | undefined {
  return params.some(p => p.kind === OPTIONS_IMPLIED) ? optionsReport(optionsSummaries(params), nowMs) : undefined;
}

export const premiumShadow = (candidates: Rows<ShadowCandidate>, nowMs: number): PremiumForwardRow[] => premiumForwardRows(candidates, nowMs);

export const heldBidShadow = (quotes: Rows<ShadowQuote>, candidates: Rows<ShadowCandidate>, nowMs: number): QuotePolicyResult[] => heldBidRows(quotes, candidates, nowMs);
