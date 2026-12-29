// Rows for the report sections whose definitions live in @midas/core
// (apps/engine/src/report/*.ts is the other caller). This file only fits the
// subscribed rows to those functions; test/record.test.ts checks that page and
// report show the same rows under the same kind.
import {
  confirmReportRows,
  decisionCases,
  evidenceObs,
  evidenceRows,
  executionRows,
  gateAttribution,
  latestExperiment,
  poolCases,
  poolingTable,
  wasResting,
  type Bar,
  type ConfirmReportRow,
  type EvidenceRow,
  type ExecutionRow,
  type GateRow,
  type PoolingRow,
  type SourceExperiment,
} from '@midas/core';
import type { AgentForecast, CalibrationSample, ConfirmWeight, Decision, DecisionScore, FittedParam, Market, Position, PriceBar, Signal, TradeOrder, VenueFill } from '@midas/stdb-bindings/types';
import { parseDetail, reasonKey, type NumberKind } from './data';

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
