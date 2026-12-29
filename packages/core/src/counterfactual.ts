// What a refused trade would have returned, and what that says about the gate
// that refused it.
//
// Every number here is hypothetical: nobody held these positions, the exit is
// a midpoint less half the spread seen at the decision, and the size is
// ignored. It exists to judge gates, never to be added to a result.
import { eventDayBootstrap, utcDay } from './cluster';
import type { Bar } from './reaction';
import type { ReasonCode } from './reasons';

type Side = 'YES' | 'NO';

/** `price` of a YES share, for a holder of `side`. */
const heldPrice = (side: Side, yes: number) => (side === 'YES' ? yes : 1 - yes);

/** The offer a buyer of `side` faces, from the YES book; undefined when that side of the book was empty or not recorded (0). */
export function askFor(side: Side, bestBid: number, bestAsk: number): number | undefined {
  const ask = side === 'YES' ? bestAsk : bestBid > 0 ? 1 - bestBid : 0;
  return ask > 0 && ask < 1 ? ask : undefined;
}

export interface HypotheticalReturn {
  exitPrice: number;
  /** entry and exit fee of one share */
  feePerShare: number;
  /** per $ of cost, entry fee included: −1 is the whole stake */
  returnPerUsd: number;
}

/**
 * One share of `side` bought at `entryAsk` as a taker and sold at `exitPrice`
 * (both in that outcome's own price), or held to `resolvedValue` (in YES
 * terms), which costs no exit fee.
 */
export function hypotheticalReturn(t: { side: Side; entryAsk: number; exitPrice?: number; feeRate: number; resolvedValue?: number }): HypotheticalReturn {
  const fee = (p: number) => t.feeRate * p * (1 - p);
  const exitPrice = t.resolvedValue !== undefined ? heldPrice(t.side, t.resolvedValue) : (t.exitPrice ?? NaN);
  const exitFee = t.resolvedValue !== undefined ? 0 : fee(exitPrice);
  const cost = t.entryAsk + fee(t.entryAsk);
  return { exitPrice, feePerShare: fee(t.entryAsk) + exitFee, returnPerUsd: (exitPrice - exitFee - cost) / cost };
}

/** A hole in the path longer than this could hide a target or a stop. */
export const MAX_PATH_GAP_MS = 10 * 60_000;

export type PlanExit =
  | { exited: true; atMs: number; /** estimated bid of the held outcome */ bid: number }
  /** `gap`: prices exist after a hole; otherwise the path just ends at `lastMs` */
  | { exited: false; gap: boolean; lastMs: number };

/**
 * Follows an exit plan along the YES mids recorded after the decision: out at
 * the first price whose bid reaches the target or the stop, else at the first
 * price from the deadline on. Like the engine, the plan is tested on the bid,
 * here the mid less half the decision-time spread.
 */
export function planExit(o: { side: Side; targetPrice: number; stopPrice: number; halfSpread: number; fromMs: number; deadlineMs: number; bars: Bar[] }): PlanExit {
  let lastMs = o.fromMs;
  for (const b of o.bars) {
    if (b.tsMs < o.fromMs) continue;
    if (b.tsMs - lastMs > MAX_PATH_GAP_MS) return { exited: false, gap: true, lastMs };
    const bid = Math.max(0, heldPrice(o.side, b.close) - o.halfSpread);
    if ((o.targetPrice > 0 && bid >= o.targetPrice) || (o.stopPrice > 0 && bid <= o.stopPrice) || b.tsMs >= o.deadlineMs) return { exited: true, atMs: b.tsMs, bid };
    lastMs = b.tsMs;
  }
  return { exited: false, gap: false, lastMs };
}

// ─────────────────────────── from decisions to gates ───────────────────────────

/** The part of a `decision` row that is needed here. */
export interface GateDecision {
  ref: string;
  conditionId: string;
  strategy: string;
  verdict: string;
  /** '' on rows from before the codes existed */
  status: string;
  codes: string[];
  attempt: number;
  createdAt: { microsSinceUnixEpoch: bigint };
}

export interface GateScore {
  decisionRef: string;
  returnPerUsd: number;
}

/** Rechecks of a decision carry its ref plus ':w<n>'. */
const chainOf = (ref: string) => ref.replace(/:w\d+$/, '');

/** Decisions grouped so that a verdict that was looked at again stays one case, attempts in order. */
export function decisionCases<D extends GateDecision>(decisions: Iterable<D>): D[][] {
  const out = new Map<string, D[]>();
  for (const d of decisions) {
    const k = chainOf(d.ref);
    out.set(k, [...(out.get(k) ?? []), d]);
  }
  for (const c of out.values()) c.sort((a, b) => a.attempt - b.attempt);
  return [...out.values()];
}

export interface FunnelRow {
  strategy: string;
  approved: number;
  skip: number;
  wait: number;
  blocked: number;
  /** rejected before the codes existed */
  uncoded: number;
}

/** Where decisions end up, per strategy: each case counts once, under its last verdict. */
export function decisionFunnel(decisions: Iterable<GateDecision>): FunnelRow[] {
  const out = new Map<string, FunnelRow>();
  for (const c of decisionCases(decisions)) {
    const d = c[c.length - 1];
    const row = out.get(d.strategy) ?? { strategy: d.strategy, approved: 0, skip: 0, wait: 0, blocked: 0, uncoded: 0 };
    if (d.verdict === 'approved') row.approved++;
    else if (d.status === 'skip' || d.status === 'wait' || d.status === 'blocked') row[d.status]++;
    else row.uncoded++;
    out.set(d.strategy, row);
  }
  return [...out.values()].sort((a, b) => (a.strategy < b.strategy ? -1 : 1));
}

/**
 * The rule accepted by the owner before any number existed (issue #50). It
 * only says what a number may be used for; nothing reads it to change a gate.
 */
export const GATE_RULE = {
  /** distinct markets a gate must have refused, alone, before anything is said */
  minMarkets: 100,
  /** a cluster interval over fewer independent events is too narrow to trust */
  minEvents: 20,
} as const;

/**
 * A gate that was changed because of these numbers is judged from then on only:
 * the old data chose the new gate. Milliseconds of the change, by code.
 */
export const GATE_CHANGED_MS: Partial<Record<ReasonCode, number>> = {};

export type GateVerdict = 'keep: saves money' | 'may be reconsidered (paper first)' | 'not enough evidence';

export function gateVerdict(r: { markets: number; events: number; low: number; high: number }): GateVerdict {
  if (r.markets < GATE_RULE.minMarkets || r.events < GATE_RULE.minEvents) return 'not enough evidence';
  if (r.high < 0) return 'keep: saves money';
  if (r.low > 0) return 'may be reconsidered (paper first)';
  return 'not enough evidence';
}

export interface GateRow {
  /** a reason code, or 'approved' for the trades that were taken */
  code: string;
  markets: number;
  events: number;
  /** mean return per $, one observation per market; widest 95% interval over markets, events and days */
  mean: number;
  low: number;
  high: number;
  /** absent on the baseline */
  verdict?: GateVerdict;
}

// someone stopped trading; that is not an opinion about the trade
const NOT_GATES = new Set(['halt', 'session_not_running']);

/**
 * What the trades each gate refused would have returned, next to the approved
 * ones scored the same way. Only refusals with a single code count: with two,
 * removing either gate would have changed nothing. A case that was approved on
 * a later look was delayed, not refused, and counts as approved.
 */
export function gateAttribution(decisions: Iterable<GateDecision>, scores: Iterable<GateScore>, eventOf: (conditionId: string) => string | undefined, changedMs: Partial<Record<string, number>> = GATE_CHANGED_MS): GateRow[] {
  const scored = new Map([...scores].map(s => [s.decisionRef, s.returnPerUsd]));
  const byCode = new Map<string, Map<string, { day: number; xs: number[] }>>();
  for (const c of decisionCases(decisions)) {
    // the first attempt is when the trade would have been made
    const d = c.find(x => x.verdict === 'approved') ?? c.find(x => scored.has(x.ref));
    const value = d && scored.get(d.ref);
    if (!d || value === undefined) continue;
    const code = d.verdict === 'approved' ? 'approved' : d.codes.length === 1 ? d.codes[0] : undefined;
    if (!code || NOT_GATES.has(code)) continue;
    const atMs = Number(d.createdAt.microsSinceUnixEpoch / 1000n);
    if (atMs < (changedMs[code] ?? 0)) continue;
    const markets = byCode.get(code) ?? new Map<string, { day: number; xs: number[] }>();
    // a market refused on several days is filed under the first
    const m = markets.get(d.conditionId);
    markets.set(d.conditionId, { day: Math.min(m?.day ?? Infinity, utcDay(atMs)), xs: [...(m?.xs ?? []), value] });
    byCode.set(code, markets);
  }
  return [...byCode]
    .map(([code, markets]) => {
      const i = eventDayBootstrap([...markets].map(([id, m]) => ({ market: id, event: eventOf(id) || id, day: m.day, value: m.xs.reduce((a, b) => a + b, 0) / m.xs.length })));
      const row = { code, markets: i.markets, events: i.events, mean: i.mean, low: i.low, high: i.high };
      return code === 'approved' ? row : { ...row, verdict: gateVerdict(row) };
    })
    .sort((a, b) => Number(b.code === 'approved') - Number(a.code === 'approved') || b.markets - a.markets || (a.code < b.code ? -1 : 1));
}
