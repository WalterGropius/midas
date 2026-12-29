// Carry, measured: do 95–99¢ favourites on this venue win more often than
// their price, and what would the live screen have earned on them?
//
// `MIDAS_CARRY_EDGE` assumes half a point. This replaces the assumption with a
// count over resolved markets. The buyer of the replay knows only the tape so
// far and the published end date; the result is read afterwards.
import {
  CARRY_BUCKETS,
  carryReturn,
  clusterBootstrap,
  compareEdge,
  DEFAULT_CARRY_LIMITS,
  edgeRow,
  firstInBand,
  firstScreened,
  firstTouches,
  onePerEvent,
  type CarryAssumptions,
  type CarryEntry,
  type EdgeRow,
  type EdgeVerdict,
  type ResolvedMarket,
} from '@midas/core';
import { config } from '../config';
import type { Conn } from '../stdb';
import { safeJson } from '../util/async';
import { listResolved, liveHalfSpread, sampleEvents, withTapes, type Resolved } from './history';
import { latestRun, type BacktestRun } from './store';

const DAY_MS = 86_400_000;
const STAKE_USD = 100;

export interface CarryOptions {
  fromMs: number;
  toMs: number;
  /** resolved markets to replay */
  markets: number;
  minVolume: number;
  /** omitted = measured on today's quotes */
  halfSpread?: number;
}

export interface CarryDetail {
  universe: { seen: number; eligible: number; sampled: number; noHistory: number; failed: number; replayed: number };
  assumptions: { halfSpread: number; halfSpreadSource: string; assumedEdge: number; stakeUsd: number };
  /** one entry per market: the first time a buyer could pay a price in the band */
  all: EdgeRow;
  nonSports: EdgeRow;
  byBucket: Record<string, EdgeRow>;
  byCategory: Record<string, EdgeRow & { feeRateNow: number; edgeAfterFeeNow: number }>;
  byDaysLeft: Record<string, EdgeRow>;
  byVolume: Record<string, EdgeRow>;
  byPeriod: Record<string, EdgeRow>;
  negativeCategories: string[];
  screen: { asCharged: ScreenResult; atFeesNow: ScreenResult };
  verdict: EdgeVerdict;
  notReconstructed: string[];
}

export interface ScreenResult {
  trades: number;
  events: number;
  losses: number;
  netPerStake: number;
  low: number;
  high: number;
  meanDaysHeld: number;
  annualized: number;
}

const NOT_RECONSTRUCTED = [
  'the order book: history holds midpoints, so the price paid is the midpoint plus one stated half-spread, and depth is unknown',
  'the end date as published at the time: only the latest one is stored, and it may have been moved',
  'disputes: the resolution status history is not published, so the disputed-market filter could not run',
  'prices between samples: the permanent history is 12-hourly, so a touch shorter than that is missed',
  'the live scanner sees only the busiest markets by 24-hour volume at the time, which is not published for the past',
  'a floor on final volume tilts the sample towards upsets, because a favourite that collapses is traded heavily while it does: compare floors before believing a loss',
];

function group(entries: CarryEntry[], key: (e: CarryEntry) => string): Record<string, EdgeRow> {
  const m = new Map<string, CarryEntry[]>();
  for (const e of entries) m.set(key(e), [...(m.get(key(e)) ?? []), e]);
  return Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, es]) => [k, edgeRow(es)]));
}

function screenResult(entries: CarryEntry[]): ScreenResult {
  const trades = onePerEvent(entries);
  const row = edgeRow(trades);
  // capital-weighted: total return over total days the stakes were locked
  const days = trades.reduce((s, e) => s + Math.max(1, e.daysHeld), 0);
  const ret = trades.reduce((s, e) => s + carryReturn(e), 0);
  return {
    trades: trades.length,
    events: row.events,
    losses: row.losses,
    netPerStake: row.net,
    low: row.netLow,
    high: row.netHigh,
    meanDaysHeld: row.meanDaysHeld,
    annualized: days > 0 ? (ret / days) * 365 : 0,
  };
}

/** The fee a category charges now: the median over its newest markets. */
export function feesNow(rows: Resolved[], recent = 50): Map<string, number> {
  const byCat = new Map<string, Resolved[]>();
  for (const r of rows) byCat.set(r.category, [...(byCat.get(r.category) ?? []), r]);
  const out = new Map<string, number>();
  for (const [c, rs] of byCat) {
    const newest = rs.sort((a, b) => b.startMs - a.startMs).slice(0, recent).map(r => r.feeRate).sort((a, b) => a - b);
    out.set(c, newest[Math.floor(newest.length / 2)] ?? 0);
  }
  return out;
}

/** Final volume, which an upset itself drives up: a hint about sampling, never a filter to trade on. */
function volumeBand(usd: number): string {
  return usd < 2_000 ? '1 under $2k' : usd < 10_000 ? '2 $2k–10k' : usd < 50_000 ? '3 $10k–50k' : usd < 500_000 ? '4 $50k–500k' : '5 over $500k';
}

/** The whole measurement, given a sample. Pure, so a synthetic tape can prove it does not look ahead. */
export function measureCarry(
  sample: (ResolvedMarket & { volumeUsd?: number })[],
  a: CarryAssumptions,
  fees: Map<string, number> = new Map()
): Omit<CarryDetail, 'universe' | 'assumptions'> {
  const volume = new Map(sample.map(m => [m.id, m.volumeUsd ?? 0]));
  const bucketed = new Map<number, CarryEntry[]>();
  for (const m of sample) for (const [b, e] of firstTouches(m, a)) bucketed.set(b, [...(bucketed.get(b) ?? []), e]);
  const first = sample.map(m => firstInBand(m, a)).filter((e): e is CarryEntry => e !== undefined);
  const nonSports = first.filter(e => e.category !== 'sports');
  const times = first.map(e => e.tMs).sort((x, y) => x - y);
  const midTime = times[Math.floor(times.length / 2)] ?? 0;

  const byCategory = Object.fromEntries(
    Object.entries(group(first, e => e.category)).map(([c, r]) => {
      const feeRateNow = fees.get(c) ?? 0;
      return [c, { ...r, feeRateNow, edgeAfterFeeNow: r.edge - feeRateNow * r.meanAsk * (1 - r.meanAsk) }];
    })
  );
  const screened = (ms: ResolvedMarket[]) => ms.map(m => firstScreened(m, a)).filter((e): e is CarryEntry => e !== undefined);
  const overall = edgeRow(nonSports);
  return {
    all: edgeRow(first),
    nonSports: overall,
    byBucket: Object.fromEntries(CARRY_BUCKETS.slice(0, -1).map(b => [`${Math.round(100 * b)}¢`, edgeRow(bucketed.get(b) ?? [])])),
    byCategory,
    byDaysLeft: group(nonSports, e => (e.daysLeft < 7 ? '02-7d' : e.daysLeft < 30 ? '07-30d' : '30-60d')),
    byVolume: group(nonSports, e => volumeBand(volume.get(e.market) ?? 0)),
    byPeriod: group(nonSports, e => (e.tMs < midTime ? '1 earlier half' : '2 later half')),
    negativeCategories: Object.entries(byCategory).filter(([, r]) => r.edge < 0).map(([c]) => c),
    screen: {
      asCharged: screenResult(screened(sample)),
      atFeesNow: screenResult(screened(sample.map(m => ({ ...m, feeRate: fees.get(m.category) ?? m.feeRate })))),
    },
    verdict: compareEdge(overall, a.assumedEdge ?? 0.005),
    notReconstructed: NOT_RECONSTRUCTED,
  };
}

export async function runCarry(o: CarryOptions): Promise<{ run: BacktestRun; detail: CarryDetail }> {
  const live = o.halfSpread === undefined ? await liveHalfSpread() : undefined;
  const halfSpread = o.halfSpread ?? (Number.isFinite(live!.median) ? live!.median : 0.005);
  const listed = await listResolved(o.fromMs, o.toMs, { minVolume: o.minVolume, minDays: DEFAULT_CARRY_LIMITS.minDays });
  const fees = feesNow(listed.rows);
  const rows = sampleEvents(listed.rows, o.markets);
  const { markets, noHistory, failed } = await withTapes(rows);
  const assumedEdge = config.structural.carryEdge;
  const measured = measureCarry(markets, { halfSpread, assumedEdge }, fees);
  const detail: CarryDetail = {
    universe: { seen: listed.seen, eligible: listed.rows.length, sampled: rows.length, noHistory, failed, replayed: markets.length },
    assumptions: {
      halfSpread,
      halfSpreadSource: live ? `median of ${live.n} open non-sports favourites quoted now (75th percentile ${(100 * live.p75).toFixed(2)}¢)` : 'given on the command line',
      assumedEdge,
      stakeUsd: STAKE_USD,
    },
    ...measured,
  };
  const s = detail.screen.asCharged;
  return {
    run: {
      strategy: 'carry',
      params: { ...o, halfSpread, assumedEdge, grainSec: 43_200 },
      fromMs: o.fromMs,
      toMs: o.toMs,
      trades: s.trades,
      markets: markets.length,
      events: s.events,
      pnlUsd: STAKE_USD * s.trades * s.netPerStake,
      pnlLowUsd: s.trades ? STAKE_USD * s.trades * s.low : undefined,
      pnlHighUsd: s.trades ? STAKE_USD * s.trades * s.high : undefined,
      detail,
    },
    detail,
  };
}

export interface MeasuredEdge {
  /** win rate minus the price paid, before fees: comparable with MIDAS_CARRY_EDGE */
  edge: number;
  low: number;
  high: number;
  /** markets behind it */
  n: number;
  /** independent events behind it */
  events: number;
}

/**
 * The edge the latest carry backtest measured for a category (as named by
 * `marketCategory`), or for every non-sports market with `'all'`. Undefined
 * when nothing was measured: absence of evidence is the caller's to handle.
 */
export function measuredCarryEdge(conn: Conn, category: string): MeasuredEdge | undefined {
  const run = latestRun(conn, 'carry');
  const d = run ? safeJson<Partial<CarryDetail>>(run.detail, {}) : undefined;
  const row = category === 'all' ? d?.nonSports : d?.byCategory?.[category];
  if (!row || !(row.n > 0) || ![row.edge, row.low, row.high].every(Number.isFinite)) return undefined;
  return { edge: row.edge, low: row.low, high: row.high, n: row.n, events: row.events };
}

const pts = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(2)}`;

export function carryTable(d: CarryDetail): string {
  const out: string[] = [];
  const u = d.universe;
  out.push(`CARRY — ${u.replayed} resolved markets replayed (${u.eligible} eligible of ${u.seen} listed; ${u.noHistory} without history, ${u.failed} failed)`);
  out.push(`price paid = midpoint + ${(100 * d.assumptions.halfSpread).toFixed(2)}¢ (${d.assumptions.halfSpreadSource}); intervals are 95%, the widest of resampling markets, events and entry days`);
  const head = `  ${'group'.padEnd(18)} ${'markets'.padStart(7)} ${'events'.padStart(6)} ${'losses'.padStart(6)} ${'paid'.padStart(7)} ${'won'.padStart(7)}  ${'edge, points'.padEnd(24)} ${'net of fee, % of stake'.padEnd(26)} held`;
  const line = (k: string, r: EdgeRow) =>
    `  ${k.padEnd(18)} ${String(r.n).padStart(7)} ${String(r.events).padStart(6)} ${String(r.losses).padStart(6)} ${(100 * r.meanAsk).toFixed(2).padStart(7)} ${(100 * r.winRate).toFixed(2).padStart(7)}  ${`${pts(r.edge)} [${pts(r.low)}, ${pts(r.high)}]`.padEnd(24)} ${`${pts(r.net)} [${pts(r.netLow)}, ${pts(r.netHigh)}]`.padEnd(26)} ${r.meanDaysHeld.toFixed(0)}d`;
  const block = (title: string, rows: Record<string, EdgeRow>) => {
    out.push('', title, head);
    for (const [k, r] of Object.entries(rows)) out.push(line(k, r));
  };
  block('FIRST TIME IN THE BAND, one entry per market', { 'non-sports': d.nonSports, 'with sports': d.all });
  block('BY PRICE BUCKET (first touch of each)', d.byBucket);
  block('BY CATEGORY', d.byCategory);
  for (const [c, r] of Object.entries(d.byCategory)) if (r.feeRateNow > 0) out.push(`    ${c}: fee rate now ${r.feeRateNow}, edge after it ${pts(r.edgeAfterFeeNow)}`);
  const sure = Object.entries(d.byCategory).filter(([, r]) => r.high < 0).map(([c]) => c);
  out.push(`  NEGATIVE EDGE: ${d.negativeCategories.join(', ') || 'none'} (interval wholly below zero: ${sure.join(', ') || 'none'})`);
  block('BY DAYS LEFT', d.byDaysLeft);
  block('BY FINAL VOLUME', d.byVolume);
  block('BY PERIOD', d.byPeriod);
  const s = (k: string, r: ScreenResult) =>
    `  ${k.padEnd(28)} trades ${r.trades}, losses ${r.losses}, net ${pts(r.netPerStake)}% of stake [${pts(r.low)}, ${pts(r.high)}], held ${r.meanDaysHeld.toFixed(0)}d, ${pts(r.annualized)}%/yr`;
  out.push('', 'THE LIVE SCREEN AS IT STANDS (one position per event)', s('at the fees then charged', d.screen.asCharged), s("at each category's fee now", d.screen.atFeesNow));
  out.push('', `Assumed edge ${pts(d.assumptions.assumedEdge)} points: the measurement ${d.verdict === 'no data' ? 'has no data' : d.verdict} it.`);
  out.push('Not reconstructed:', ...d.notReconstructed.map(x => `  - ${x}`));
  return out.join('\n');
}
