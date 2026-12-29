// The long-dated YES premium on resolved markets: was YES dearer than it
// happened, and would the engine's drawdown switch have let anyone collect it?
//
// The rule lives in packages/core/src/premium.ts and is not tuned here. Every
// row but one is secondary: the net interval at a 1¢ half-spread decides, and
// the switch simulation at 1% a position decides the size.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  clusterBootstrap,
  clusterRatio,
  DEFAULT_RISK,
  premiumCost,
  premiumEntry,
  premiumNet,
  premiumVerdict,
  PREMIUM_RULE,
  switchFrequency,
  type HoldTrade,
  type Interval,
  type PremiumDrop,
  type PremiumEntry,
  type PremiumMarket,
  type PremiumVariant,
  type PremiumVerdict,
  type SwitchOptions,
  type SwitchRow,
  type TapePoint,
} from '@midas/core';
import { feesNow } from './carry';
import { listOpen, listResolved, listUnsettled, withTapes, type Resolved, type TapeCache } from './history';
import type { BacktestRun } from './store';

const DAY_MS = 86_400_000;
const HALF_SPREAD = 0.01;
const SHARES = 100;
/** the shortest published life the rule can enter: 48 h of age plus 45 days */
const MIN_LIFE_DAYS = 47;
const SIZES = [0.0025, 0.005, 0.01, 0.02, 0.03];

export interface PremiumOptions {
  fromMs: number;
  toMs: number;
  /** listing floor; the rule's own $5,000 applies on top */
  minVolume: number;
  /** throwaway directory for fetched listings and price lives */
  cacheDir?: string;
}

const NOT_RECONSTRUCTED = [
  'the order book: history holds 12-hour midpoints, so the spread and the depth at entry are unknown and the cost is an assumption',
  'the end date as first published: only the latest one is stored, and markets moved out of the window are missing',
  'the volume floor: it is final volume, known only after the fact',
  'which markets the live scanner would have seen',
];

/** Points of $1 per share. */
export interface PremiumRow extends Interval {
  /** mean YES midpoint at entry, and how often YES paid */
  meanMid: number;
  yesRate: number;
}

export interface PremiumDetail {
  universe: { seen: number; eligible: number; noHistory: number; failed: number; replayed: number; dropped: Partial<Record<PremiumDrop, number>> };
  rule: typeof PREMIUM_RULE;
  net1c: PremiumRow;
  net3c: PremiumRow;
  gross: PremiumRow;
  secondary: Record<string, PremiumRow>;
  byEntryHalf: Record<string, PremiumRow>;
  byCategory: Record<string, PremiumRow>;
  byVolume: Record<string, PremiumRow>;
  negRiskByMidSum: Record<string, PremiumRow>;
  /** profit per dollar staked, and per dollar locked for a year */
  returnOnStake: Interval;
  returnPerDollarYear: Interval;
  medianDaysHeld: { losers: number; winners: number };
  drawdownSwitch: Record<string, SwitchRow[]>;
  verdict: PremiumVerdict;
  notReconstructed: string[];
}

function row(entries: PremiumEntry[], value: (e: PremiumEntry) => number, cluster: (e: PremiumEntry) => string = e => e.event): PremiumRow {
  const mean = (f: (e: PremiumEntry) => number) => (entries.length ? entries.reduce((s, e) => s + f(e), 0) / entries.length : 0);
  return { ...clusterBootstrap(entries.map(e => ({ cluster: cluster(e), value: value(e) }))), meanMid: mean(e => e.mid), yesRate: mean(e => e.payoutYes) };
}

const net1c = (e: PremiumEntry) => premiumNet(e, HALF_SPREAD);

function groupRows(entries: PremiumEntry[], key: (e: PremiumEntry) => string): Record<string, PremiumRow> {
  const m = new Map<string, PremiumEntry[]>();
  for (const e of entries) m.set(key(e), [...(m.get(key(e)) ?? []), e]);
  return Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, es]) => [k, row(es, net1c)]));
}

const volumeTier = (usd: number) => (usd < 5_000 ? '0 under $5k (below the rule)' : usd < 50_000 ? '1 $5k–50k' : usd < 500_000 ? '2 $50k–500k' : '3 over $500k');
const entryHalf = (e: PremiumEntry) => `${new Date(e.tMs).getUTCFullYear()} H${new Date(e.tMs).getUTCMonth() < 6 ? 1 : 2}`;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;

function select(sample: PremiumMarket[], v: PremiumVariant = {}): { entries: PremiumEntry[]; dropped: Partial<Record<PremiumDrop, number>> } {
  const entries: PremiumEntry[] = [];
  const dropped: Partial<Record<PremiumDrop, number>> = {};
  for (const m of sample) {
    const e = premiumEntry(m, v);
    if (typeof e === 'string') dropped[e] = (dropped[e] ?? 0) + 1;
    else entries.push(e);
  }
  return { entries, dropped };
}

export function toHold(e: PremiumEntry): HoldTrade {
  return {
    event: e.event,
    tMs: e.tMs,
    closedMs: e.closedMs,
    cost: premiumCost(e, HALF_SPREAD),
    payout: 1 - e.payoutYes,
    markAt: t => {
      const p = e.tape.at(t);
      return p === undefined ? undefined : 1 - p;
    },
  };
}

function switchRows(entries: PremiumEntry[], fromMs: number, toMs: number, runs?: number): Record<string, SwitchRow[]> {
  const trades = entries.map(toHold);
  // a run lasts a year and stays inside the window: past its end, markets with later end dates are missing
  const base: SwitchOptions = { size: 0.01, runs, startFromMs: fromMs, startToMs: Math.max(fromMs, toMs - 365 * DAY_MS) };
  const run = (o: Partial<SwitchOptions>) => switchFrequency(trades, { ...base, ...o });
  return {
    'marked to the midpoint, 40% gross': SIZES.map(size => run({ size })),
    'held at cost, 40% gross': [run({ markAtCost: true })],
    'marked, at most 15 positions (engine default)': [run({ limits: { maxOpenPositions: DEFAULT_RISK.maxOpenPositions } })],
    'marked, everything may be deployed': [run({ limits: { maxGrossExposurePct: 1 } })],
  };
}

export interface MeasureOptions {
  fromMs: number;
  toMs: number;
  /** markets of the window without a payout, marked as won by YES */
  unsettled?: PremiumMarket[];
  /** the fee each category charges now */
  fees?: Map<string, number>;
  /** simulated accounts per row, default 1,000 */
  runs?: number;
}

type Measured = Omit<PremiumDetail, 'universe'> & { entries: PremiumEntry[]; dropped: Partial<Record<PremiumDrop, number>> };

/** The whole measurement, given a sample. Pure, so synthetic tapes can test it. */
export function measurePremium(sample: PremiumMarket[], o: MeasureOptions): Measured {
  const { entries, dropped } = select(sample);
  const firstOfEvent = new Map<string, PremiumEntry>();
  for (const e of entries) if (e.tMs < (firstOfEvent.get(e.event)?.tMs ?? Infinity)) firstOfEvent.set(e.event, e);
  const midSum = new Map<string, number>();
  for (const m of sample) {
    if (!m.negRisk) continue;
    const p = m.tape.after(m.startMs + PREMIUM_RULE.minAgeMs - 1)[0];
    if (p && p.tMs < m.closedMs) midSum.set(m.event, (midSum.get(m.event) ?? 0) + p.p);
  }
  const at = (days: number) => row(select(sample, { minAgeMs: days * DAY_MS }).entries, net1c);
  const deciding = row(entries, net1c);
  const drawdownSwitch = switchRows(entries, o.fromMs, o.toMs, o.runs);
  const cost = (e: PremiumEntry) => premiumCost(e, HALF_SPREAD);
  return {
    entries,
    dropped,
    rule: PREMIUM_RULE,
    net1c: deciding,
    net3c: row(entries, e => premiumNet(e, 0.03)),
    gross: row(entries, e => e.mid - e.payoutYes),
    secondary: {
      'one market per event': row([...firstOfEvent.values()], net1c),
      'by entry month (clusters)': row(entries, net1c, e => new Date(e.tMs).toISOString().slice(0, 7)),
      "at each category's fee now": row(entries, e => premiumNet(e, HALF_SPREAD, o.fees?.get(e.category) ?? e.feeRate)),
      'closed within 12 h kept in': row(select(sample, { closeBufferMs: 0 }).entries, net1c),
      'unsettled markets as lost': row([...entries, ...select(o.unsettled ?? []).entries], net1c),
      'published life ≥ 50 d': row(select(sample.filter(m => m.endMs - m.startMs >= 50 * DAY_MS)).entries, net1c),
      'entry at 7 d': at(7),
      'entry at 14 d': at(14),
      'entry at 30 d': at(30),
      'YES 10–30¢': row(entries.filter(e => e.mid < 0.3), net1c),
      'YES 30–60¢': row(entries.filter(e => e.mid >= 0.3 && e.mid < 0.6), net1c),
      'YES 60–90¢': row(entries.filter(e => e.mid >= 0.6), net1c),
    },
    byEntryHalf: groupRows(entries, entryHalf),
    byCategory: groupRows(entries, e => e.category),
    byVolume: groupRows(select(sample, { minVolumeUsd: 0 }).entries, e => volumeTier(e.volumeUsd)),
    negRiskByMidSum: groupRows(select(sample, { negRisk: true }).entries, e => ((midSum.get(e.event) ?? 0) > 1.05 ? 'Σ mids > 1.05' : 'Σ mids ≤ 1.05')),
    returnOnStake: clusterRatio(entries.map(e => ({ cluster: e.event, num: net1c(e), den: cost(e) }))),
    returnPerDollarYear: clusterRatio(entries.map(e => ({ cluster: e.event, num: net1c(e), den: (cost(e) * Math.max(1, e.daysHeld)) / 365 }))),
    medianDaysHeld: { losers: median(entries.filter(e => e.payoutYes === 1).map(e => e.daysHeld)), winners: median(entries.filter(e => e.payoutYes === 0).map(e => e.daysHeld)) },
    drawdownSwitch,
    verdict: premiumVerdict(deciding, drawdownSwitch['marked to the midpoint, 40% gross']),
    notReconstructed: NOT_RECONSTRUCTED,
  };
}

/** Listings as JSON, price lives as one appended line each. */
function diskCache(dir: string): TapeCache & { listing<T>(name: string, load: () => Promise<T>): Promise<T> } {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'tapes.jsonl');
  const tapes = new Map<string, TapePoint[]>();
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      try {
        const [token, points] = JSON.parse(line) as [string, [number, number][]];
        tapes.set(token, points.map(([tMs, p]) => ({ tMs, p })));
      } catch {
        // a line cut off by an interrupted run is fetched again
      }
    }
  }
  return {
    get: token => tapes.get(token),
    put: (token, points) => appendFileSync(file, `${JSON.stringify([token, points.map(x => [x.tMs, x.p])])}\n`),
    async listing<T>(name: string, load: () => Promise<T>): Promise<T> {
      const path = join(dir, `${name}.json`);
      if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as T;
      const value = await load();
      writeFileSync(path, JSON.stringify(value));
      return value;
    },
  };
}

export async function runPremium(o: PremiumOptions): Promise<{ run: BacktestRun; detail: PremiumDetail; entries: (PremiumEntry & { yesTokenId: string })[] }> {
  const cache = o.cacheDir ? diskCache(o.cacheDir) : undefined;
  const cached = <T>(name: string, load: () => Promise<T>) => (cache ? cache.listing(`${name}-${o.fromMs}-${o.toMs}-${o.minVolume}`, load) : load());
  const opts = { minVolume: o.minVolume, minDays: MIN_LIFE_DAYS };
  const listed = await cached('resolved', () => listResolved(o.fromMs, o.toMs, opts));
  const open = await cached('unsettled', () => listUnsettled(o.fromMs, o.toMs, { ...opts, minVolume: Math.max(o.minVolume, PREMIUM_RULE.minVolumeUsd) }));
  // most markets of the past were free of fees; what a category charges now is read from markets open now
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const openNow = await cached('open-now', () => listOpen(today, today + 60 * DAY_MS, { minVolume: PREMIUM_RULE.minVolumeUsd, minDays: 0 }));
  const usable = (r: Resolved) => r.yesNo && !r.sports;
  const { markets, noHistory, failed } = await withTapes(listed.rows.filter(usable), cache);
  const unsettled = await withTapes(open.filter(r => usable(r) && !r.negRisk), cache);
  const { entries, dropped, ...measured } = measurePremium(markets, { fromMs: o.fromMs, toMs: o.toMs, unsettled: unsettled.markets, fees: feesNow(openNow) });
  const detail: PremiumDetail = { universe: { seen: listed.seen, eligible: listed.rows.length, noHistory, failed, replayed: markets.length, dropped }, ...measured };
  const d = detail.net1c;
  const tokens = new Map(markets.map(m => [m.id, m.yesTokenId]));
  return {
    run: {
      strategy: 'premium',
      params: { ...o, cacheDir: undefined, halfSpread: HALF_SPREAD, sharesPerMarket: SHARES, grainSec: 43_200, rule: PREMIUM_RULE },
      fromMs: o.fromMs,
      toMs: o.toMs,
      trades: d.n,
      markets: markets.length,
      events: d.clusters,
      pnlUsd: SHARES * d.n * d.mean,
      pnlLowUsd: d.n ? SHARES * d.n * d.low : undefined,
      pnlHighUsd: d.n ? SHARES * d.n * d.high : undefined,
      detail,
    },
    detail,
    entries: entries.map(e => ({ ...e, yesTokenId: tokens.get(e.market)! })),
  };
}

const pts = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(2)}`;
const interval = (r: Interval) => `${pts(r.mean)} [${pts(r.low)}, ${pts(r.high)}]`;

export function premiumTable(d: PremiumDetail): string {
  const u = d.universe;
  const out = [
    `PREMIUM — buy NO in long-dated markets, hold to resolution: ${u.replayed} non-sports Yes/No markets replayed (${u.eligible} long enough of ${u.seen} listed; ${u.noHistory} without history, ${u.failed} failed)`,
    `not entered: ${Object.entries(u.dropped).map(([k, n]) => `${k} ${n}`).join(', ')}`,
    'points of $1 per share; intervals are 95%, resampled by event',
  ];
  const line = (k: string, r: PremiumRow) =>
    `  ${k.padEnd(30)} ${String(r.n).padStart(6)} ${String(r.clusters).padStart(6)}  ${interval(r).padEnd(26)} YES at ${(100 * r.meanMid).toFixed(1)}¢, paid ${(100 * r.yesRate).toFixed(1)}%`;
  const block = (title: string, rows: Record<string, PremiumRow>) => out.push('', `${title.padEnd(32)} ${'markets'.padStart(6)} ${'events'.padStart(6)}  points`, ...Object.entries(rows).map(([k, r]) => line(k, r)));
  block('THE RULE', { 'net of fee and 1¢ (decides)': d.net1c, 'net of fee and 3¢': d.net3c, gross: d.gross });
  block('BY ENTRY HALF-YEAR, net 1¢', d.byEntryHalf);
  block('SECONDARY, net 1¢', d.secondary);
  block('BY CATEGORY, net 1¢', d.byCategory);
  block('CONTROL: FINAL VOLUME, net 1¢', d.byVolume);
  block('CONTROL: NEG-RISK GROUPS, net 1¢', d.negRiskByMidSum);
  out.push('', `Return on the stake ${interval(d.returnOnStake)}%, per dollar-year locked ${interval(d.returnPerDollarYear)}%; losers held a median ${d.medianDaysHeld.losers.toFixed(0)} days, winners ${d.medianDaysHeld.winners.toFixed(0)}.`);
  out.push('', `THE 15% DRAWDOWN SWITCH, one-year runs with whole events resampled`);
  for (const [k, rows] of Object.entries(d.drawdownSwitch)) {
    out.push(`  ${k}`);
    for (const r of rows) {
      out.push(
        `    ${(100 * r.size).toFixed(2)}% a position: fires in ${(100 * r.fired).toFixed(1)}% of ${r.runs} runs${r.medianDaysToFire === undefined ? '' : ` (median day ${r.medianDaysToFire.toFixed(0)})`}; drawdown median ${(100 * r.medianMaxDrawdown).toFixed(1)}%, p95 ${(100 * r.p95MaxDrawdown).toFixed(1)}%; ${r.medianTaken} positions; $1 ends at $${r.medianFinal.toFixed(2)}`
      );
    }
  }
  out.push('', `Verdict: ${d.verdict.text}.`, 'Not reconstructed:', ...d.notReconstructed.map(x => `  - ${x}`));
  return out.join('\n');
}
