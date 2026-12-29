// The results so far, one block per strategy: as text (`npm run report`), as an
// object (GET /api/report) and as a short daily message to the alert channels.
// It answers one question — is any of this making money on paper? — from the
// ledger alone: realized PnL is net of fees on both sides and open positions
// are shown at their mark. Every section says whether its numbers are results
// or estimates, and an estimate is never added to a result.
import { calibrationChecks } from '@midas/core';
import { config } from './config';
import type { Handler } from './ledger/types';
import { EXTRA_SECTIONS } from './report/extra';
import { connectStdb, haltAll, type Conn } from './stdb';
import { readiness, READINESS_RULES, type Readiness } from './trade/readiness';

/**
 * 'result': booked in the ledger, or measured against what really happened.
 * 'estimate': a model, simulation or hypothetical fill; nobody earned it.
 */
export type NumberKind = 'result' | 'estimate';

export interface Section<R> {
  kind: NumberKind;
  /** how the numbers came about, in one line */
  basis: string;
  rows: R[];
}

export interface PositionRow {
  mode: string;
  strategy: string;
  closed: number;
  wins: number;
  realizedUsd: number;
  open: number;
  /** open positions at their mark, minus cost with entry fees */
  unrealizedUsd: number;
  markets: number;
  /** positions closed in the last 24 h and what they made */
  closedDay: number;
  realizedDayUsd: number;
}

export interface SessionRow {
  id: string;
  name: string;
  mode: string;
  status: string;
  statusReason: string;
  equityUsd: number;
  bankrollUsd: number;
  feesPaidUsd: number;
}

export interface RewardRow {
  conditionId: string;
  title: string;
  usdPerDay: number;
  capitalUsd: number;
  reasons: string[];
}

export interface CarryRow {
  conditionId: string;
  title: string;
  annualYield: number;
}

export interface EquityRow {
  strategy: string;
  recorded: number;
  actionable: number;
  scored: number;
  /** absent until a signal is scored */
  meanReturn?: number;
  meanExcess?: number;
  positiveShare?: number;
}

export interface EquityOrderRow {
  /** 'paper' = the broker's paper account, 'sim' = filled from daily bars */
  mode: string;
  strategy: string;
  /** signals fully bought and sold again */
  roundTrips: number;
  wins: number;
  realizedUsd: number;
  /** signals still holding shares, at cost */
  open: number;
  openCostUsd: number;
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

export interface BacktestRow {
  id: string;
  strategy: string;
  from: string;
  to: string;
  trades: number;
  markets: number;
  /** what the interval was resampled over: events, or months for equities; 0 = a run from before this was stored */
  events: number;
  pnlUsd: number;
  /** interval of the PnL, when the run computed one */
  pnlLowUsd?: number;
  pnlHighUsd?: number;
  createdAt: string;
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

export interface ReflexRow {
  key: string;
  provider: string;
  version: number;
  resolved: number;
  /** absent until something resolved */
  brier?: number;
  hitRate?: number;
  trialsKept: number;
  trialsReverted: number;
}

export interface FeedRow {
  feed: string;
  itemsDay: number;
  medianLagSec?: number;
  consecutiveFailures: number;
  lastOkAt?: string;
  failingSince?: string;
}

export interface LagRow {
  bucket: string;
  closed: number;
  wins: number;
  realizedUsd: number;
  open: number;
  unrealizedUsd: number;
  markets: number;
}

export interface ReportData {
  generatedAt: string;
  haltAll: boolean;
  positions: Section<PositionRow>;
  sessions: Section<SessionRow>;
  readiness: Readiness;
  rewards: Section<RewardRow>;
  carry: Section<CarryRow> & { listed: number };
  equities: Section<EquityRow> & { linksResolved: number; linksWaiting: number };
  // present only once their tables have rows
  reactionLag?: Section<LagRow>;
  shadow?: Section<ShadowRow>;
  backtests?: Section<BacktestRow>;
  bands?: Section<BandRow>;
  reflexes?: Section<ReflexRow>;
  feeds?: Section<FeedRow>;
  equityOrders?: Section<EquityOrderRow>;
  /** sections from report/extra.ts, by id; those without rows are left out */
  extra: Record<string, Section<unknown>>;
}

const DAY_MS = 86_400_000;
const ms = (t: { microsSinceUnixEpoch: bigint }) => Number(t.microsSinceUnixEpoch / 1000n);
const iso = (t: { microsSinceUnixEpoch: bigint } | undefined) => (t ? new Date(ms(t)).toISOString() : undefined);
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

type Position = ReturnType<Conn['db']['position']['iter']> extends Iterable<infer P> ? P : never;

/** Closed and open positions counted apart: an open gain is not a win yet. */
function tally(ps: Position[]) {
  const closed = ps.filter(p => p.closed);
  const open = ps.filter(p => !p.closed);
  return {
    closed: closed.length,
    wins: closed.filter(p => p.realizedPnlUsd > 0).length,
    // includes what open positions have already sold
    realizedUsd: sum(ps.map(p => p.realizedPnlUsd)),
    open: open.length,
    // cost carries the entry fees
    unrealizedUsd: sum(open.map(p => p.shares * p.markPrice - p.costUsd)),
    markets: new Set(ps.map(p => p.conditionId)).size,
  };
}

function positionRows(conn: Conn, nowMs: number): PositionRow[] {
  return groupBy(conn.db.position.iter(), p => `${p.mode}\n${p.strategy}`).map(([, ps]) => {
    // a closed row is never touched again, so its last update is the closing fill
    const day = ps.filter(p => p.closed && nowMs - ms(p.updatedAt) < DAY_MS);
    return { mode: ps[0].mode, strategy: ps[0].strategy, ...tally(ps), closedDay: day.length, realizedDayUsd: sum(day.map(p => p.realizedPnlUsd)) };
  });
}

const LAG_BUCKETS: [string, number][] = [
  ['under 2 min', 2],
  ['2–10 min', 10],
  ['10–30 min', 30],
  ['30 min or more', Infinity],
];
const LAG_UNKNOWN = 'unknown';

/** Paper reaction trades by how old the news was when the engine decided. */
function lagRows(conn: Conn): LagRow[] {
  const positions = [...conn.db.position.iter()].filter(p => p.mode === 'paper' && p.strategy === 'reaction');
  if (positions.length === 0) return [];
  const published = new Map([...conn.db.newsItem.iter()].map(n => [n.id, ms(n.publishedAt)]));
  const newsOf = new Map([...conn.db.signal.iter()].map(s => [s.ref, s.newsId]));
  const entries = new Map(groupBy([...conn.db.decision.iter()].filter(d => d.verdict === 'approved' && d.strategy === 'reaction'), d => `${d.sessionId}|${d.conditionId}|${d.action}`));
  const bucketOf = (p: Position): string => {
    // the decision that opened it: the last approval for this market and side before the first fill
    const d = (entries.get(`${p.sessionId}|${p.conditionId}|BUY_${p.outcome}`) ?? [])
      .filter(x => ms(x.createdAt) <= ms(p.openedAt))
      .sort((a, b) => ms(b.createdAt) - ms(a.createdAt))[0];
    const newsId = d && newsOf.get(d.signalRef);
    const at = newsId === undefined ? undefined : published.get(newsId);
    if (!d || at === undefined) return LAG_UNKNOWN;
    const min = (ms(d.createdAt) - at) / 60_000;
    // a feed that dates its items in the future says nothing about our lag
    return min < 0 ? LAG_UNKNOWN : LAG_BUCKETS.find(([, below]) => min < below)![0];
  };
  const groups = new Map(groupBy(positions, bucketOf));
  return [...LAG_BUCKETS.map(([b]) => b), LAG_UNKNOWN].filter(b => groups.has(b)).map(bucket => ({ bucket, ...tally(groups.get(bucket)!) }));
}

function shadowRows(conn: Conn): ShadowRow[] {
  return groupBy(conn.db.shadowQuoteDay.iter(), d => d.policy).map(([policy, ds]) => {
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

function backtestRows(conn: Conn): BacktestRow[] {
  return groupBy(conn.db.backtestRun.iter(), r => r.strategy).map(([strategy, runs]) => {
    const r = runs.reduce((a, b) => (ms(b.createdAt) > ms(a.createdAt) ? b : a));
    return {
      id: r.id,
      strategy,
      from: new Date(Number(r.fromMs)).toISOString(),
      to: new Date(Number(r.toMs)).toISOString(),
      trades: r.trades,
      markets: r.markets,
      events: r.events,
      pnlUsd: r.pnlUsd,
      pnlLowUsd: r.pnlLowUsd,
      pnlHighUsd: r.pnlHighUsd,
      createdAt: iso(r.createdAt)!,
    };
  });
}

function bandRows(conn: Conn): BandRow[] {
  const groups = groupBy(conn.db.pathBand.iter(), b => `${b.model}\n${String(b.horizonMin).padStart(8, '0')}`);
  return groups.flatMap(([, bs]) => {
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

function reflexRows(conn: Conn): ReflexRow[] {
  const trials = new Map(groupBy(conn.db.evolutionTrial.iter(), t => t.subject));
  return [...conn.db.reflex.iter()]
    .map(r => {
      const mine = trials.get(`reflex:${r.key}`) ?? [];
      return {
        key: r.key,
        provider: r.provider,
        version: r.version,
        resolved: r.nResolved,
        // the columns hold 0 until there is evidence, which would read as a perfect score
        brier: r.nResolved > 0 ? r.brier : undefined,
        hitRate: r.nResolved > 0 ? r.hitRate : undefined,
        trialsKept: mine.filter(t => t.decision === 'kept').length,
        trialsReverted: mine.filter(t => t.decision === 'reverted').length,
      };
    })
    .filter(r => r.resolved > 0 || r.trialsKept + r.trialsReverted > 0)
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

function feedRows(conn: Conn): FeedRow[] {
  return [...conn.db.feedHealth.iter()]
    .map(f => ({
      feed: f.feed,
      itemsDay: f.itemsDay,
      medianLagSec: f.medianLagSec,
      consecutiveFailures: f.consecutiveFailures,
      lastOkAt: iso(f.lastOkAt),
      failingSince: iso(f.failingSince),
    }))
    .sort((a, b) => b.consecutiveFailures - a.consecutiveFailures || (a.feed < b.feed ? -1 : 1));
}

function equityOrderRows(conn: Conn): EquityOrderRow[] {
  const strategyOf = new Map([...conn.db.equitySignal.iter()].map(s => [s.ref, s.strategy]));
  const trips = groupBy(conn.db.equityOrder.iter(), o => `${o.mode}\n${o.signalRef}`).map(([, os]) => {
    const side = (s: string) => os.filter(o => o.side === s && o.filledQty > 0);
    const total = (xs: typeof os, f: (o: (typeof os)[number]) => number) => sum(xs.map(f));
    const bought = total(side('BUY'), o => o.filledQty);
    const sold = Math.min(bought, total(side('SELL'), o => o.filledQty));
    const cost = total(side('BUY'), o => o.filledQty * o.filledAvgPrice + o.feeUsd);
    const proceeds = total(side('SELL'), o => o.filledQty * o.filledAvgPrice - o.feeUsd);
    const soldShare = bought > 0 ? sold / bought : 0;
    return { mode: os[0].mode, strategy: strategyOf.get(os[0].signalRef) ?? 'unknown', bought, closed: bought > 0 && bought - sold <= 1e-6, realized: proceeds - cost * soldShare, openCost: cost * (1 - soldShare) };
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

function equityRows(conn: Conn): EquityRow[] {
  const signals = [...conn.db.equitySignal.iter()];
  return ['supply', 'ipo'].map(strategy => {
    const sig = signals.filter(s => s.strategy === strategy);
    const acted = sig.filter(s => s.direction !== 0);
    const returns = acted.map(s => s.realizedReturn).filter((x): x is number => x !== undefined);
    const excess = acted.filter(s => s.realizedReturn !== undefined).map(s => s.excessReturn).filter((x): x is number => x !== undefined);
    return {
      strategy,
      recorded: sig.length,
      actionable: acted.length,
      scored: returns.length,
      meanReturn: mean(returns),
      meanExcess: mean(excess),
      positiveShare: mean(returns.map(x => (x > 0 ? 1 : 0))),
    };
  });
}

export function buildReportData(conn: Conn, nowMs = Date.now()): ReportData {
  const opps = [...conn.db.opportunity.iter()].sort((a, b) => b.score - a.score);
  const carries = opps.filter(o => o.kind === 'carry');
  const links = [...conn.db.equityLink.iter()];
  const section = <R>(kind: NumberKind, basis: string, rows: R[]): Section<R> => ({ kind, basis, rows });
  const optional = <R>(kind: NumberKind, basis: string, rows: R[]) => (rows.length ? section(kind, basis, rows) : undefined);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    haltAll: haltAll(conn),
    positions: section('result', 'fills booked in the ledger, net of fees; open positions at their mark', positionRows(conn, nowMs)),
    sessions: section(
      'result',
      'account balances; equity counts open positions at their mark',
      [...conn.db.session.iter()].map(s => ({ id: s.id.toString(), name: s.name, mode: s.mode, status: s.status, statusReason: s.statusReason, equityUsd: s.equityUsd, bankrollUsd: s.bankrollUsd, feesPaidUsd: s.feesPaidUsd }))
    ),
    readiness: readiness(conn),
    rewards: section(
      'estimate',
      'modelled income of a quote nobody placed; losses from fills are not included',
      opps.filter(o => o.kind === 'reward').map(o => ({ conditionId: o.conditionId, title: o.title, usdPerDay: o.score, capitalUsd: o.capitalUsd, reasons: o.reasons }))
    ),
    carry: {
      ...section('estimate', 'yearly yield if the favourite wins; the risk that it loses is not included', carries.filter(o => o.ok).map(o => ({ conditionId: o.conditionId, title: o.title, annualYield: o.score }))),
      listed: carries.length,
    },
    equities: {
      ...section('result', 'signals recorded in advance, scored against realized prices net of assumed costs; no orders behind them', equityRows(conn)),
      linksResolved: links.filter(l => l.customer).length,
      linksWaiting: links.filter(l => !l.customer).length,
    },
    reactionLag: optional('result', 'paper reaction trades, by time from publication to decision', lagRows(conn)),
    shadow: optional('estimate', 'hypothetical quotes filled from the real trade tape; the reward share is modelled', shadowRows(conn)),
    backtests: optional('estimate', 'rules replayed on past prices; latest run per strategy', backtestRows(conn)),
    bands: optional('result', 'stored forecasts against the realized price, last 14 days; forecasts on one market overlap', bandRows(conn)),
    reflexes: optional('result', 'fast yes/no judgements against realized outcomes; lower Brier is better', reflexRows(conn)),
    feeds: optional('result', 'measured while polling; lag is publication to arrival', feedRows(conn)),
    equityOrders: optional('result', "'paper' = fills on the broker's paper account; 'sim' = an estimate, filled from daily bars", equityOrderRows(conn)),
    extra: Object.fromEntries(EXTRA_SECTIONS.map(x => [x.id, x.build(conn, nowMs)] as const).filter(([, s]) => s.rows.length > 0)),
  };
}

const usd = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const share = (n: number, of: number) => (of ? pct(n / of) : '–');
const duration = (sec: number) => (sec < 90 ? `${Math.round(sec)} s` : sec < 5400 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(1)} h`);

export function renderReport(d: ReportData): string {
  const out: string[] = [];
  const head = (title: string, s: { kind: NumberKind; basis: string }) => out.push('', `${title} [${s.kind}] ${s.basis}`);
  const trades = (r: { closed: number; wins: number; realizedUsd: number; open: number; unrealizedUsd: number; markets: number }) =>
    `closed ${String(r.closed).padStart(4)} (${share(r.wins, r.closed)} won)  realized ${usd(r.realizedUsd).padStart(10)}  open ${String(r.open).padStart(3)} at ${usd(r.unrealizedUsd).padStart(9)}  markets ${r.markets}`;

  if (d.haltAll) out.push('GLOBAL HALT IS ON: no session trades', '');
  out.push(`PREDICTION MARKETS by mode / strategy [${d.positions.kind}] ${d.positions.basis}`);
  if (d.positions.rows.length === 0) out.push('  no positions yet');
  for (const r of d.positions.rows) out.push(`  ${`${r.mode} / ${r.strategy}`.padEnd(18)} ${trades(r)}`);

  if (d.reactionLag) {
    head('REACTION TRADES BY NEWS AGE', d.reactionLag);
    for (const r of d.reactionLag.rows) out.push(`  ${r.bucket.padEnd(18)} ${trades(r)}`);
  }

  head('SESSIONS', d.sessions);
  if (d.sessions.rows.length === 0) out.push('  none yet');
  for (const s of d.sessions.rows) out.push(`  #${s.id} ${s.name.slice(0, 30).padEnd(30)} ${s.mode.padEnd(5)} ${s.status.padEnd(9)} equity ${usd(s.equityUsd)} of ${usd(s.bankrollUsd)}  fees ${usd(s.feesPaidUsd)}`);

  const r = d.readiness;
  out.push('', `LIVE READINESS [result] ${r.ready ? 'READY' : 'not ready'}`);
  if (r.resolved > 0) {
    out.push(`  resolved markets ${r.resolved} in ${r.forecastEvents} events on ${r.forecastDays} days (${r.forecastRows} forecasts)  Brier model ${r.brierModel.toFixed(4)} vs market ${r.brierMarket.toFixed(4)} (95% bound of the difference ${r.brierDiffHigh.toFixed(4)}, must be below 0)`);
    const calibration = calibrationChecks(r.calibration, READINESS_RULES.calibration).map(c => `${c.id} ${c.value}`);
    out.push(`  calibration: ${calibration.join(', ')}; raw ECE ${r.ece.toFixed(3)} (for information)`);
  }
  if (r.tradedMarkets > 0) out.push(`  closed trades ${r.tradeCount} on ${r.tradedMarkets} markets in ${r.tradedEvents} events  mean PnL per market, 5% bound: ${usd(r.pnlLow)} closed, ${usd(r.pnlLowWithOpen)} with open positions`);
  for (const why of r.reasons) out.push(`  - ${why}`);

  if (d.backtests) {
    head('BACKTESTS', d.backtests);
    for (const b of d.backtests.rows) {
      const interval = b.pnlLowUsd !== undefined && b.pnlHighUsd !== undefined ? `interval ${usd(b.pnlLowUsd)} to ${usd(b.pnlHighUsd)}` : 'no interval computed';
      out.push(`  ${b.strategy.padEnd(9)} PnL ${usd(b.pnlUsd).padStart(10)} (${interval})  ${b.trades} trades on ${b.markets} markets, ${b.events ? `${b.events} clusters, ` : ''}${b.from.slice(0, 10)} to ${b.to.slice(0, 10)}`);
    }
  }

  head('LIQUIDITY REWARDS', d.rewards);
  if (d.rewards.rows.length === 0) out.push('  no scan yet');
  for (const o of d.rewards.rows.slice(0, 8)) out.push(`  ${usd(o.usdPerDay).padStart(8)}/day on ${usd(o.capitalUsd).padStart(8)}  ${o.title.slice(0, 70)}${o.reasons.length ? `  [${o.reasons[0].slice(0, 50)}]` : ''}`);
  if (d.shadow) {
    head('REWARD QUOTING, SHADOW BOOK', d.shadow);
    for (const s of d.shadow.rows) out.push(`  ${s.policy.padEnd(18)} net ${usd(s.netUsd).padStart(9)} = rewards ${usd(s.rewardUsd)} + fills ${usd(s.fillPnlUsd)} + inventory ${usd(s.inventoryMarkUsd)}  over ${s.marketDays.toFixed(2)} market-days, ${s.days} days`);
  }
  head(`CARRY CANDIDATES (${d.carry.rows.length} of ${d.carry.listed} pass the screen)`, d.carry);
  for (const o of d.carry.rows.slice(0, 8)) out.push(`  ${pct(o.annualYield).padStart(7)}/yr  ${o.title.slice(0, 80)}`);

  head('EQUITY SIGNALS', d.equities);
  out.push(`  supplier → customer links: ${d.equities.linksResolved} resolved, ${d.equities.linksWaiting} awaiting a ticker`);
  for (const e of d.equities.rows) {
    const scored = e.meanReturn === undefined ? '' : `: mean return ${pct(e.meanReturn)}, vs benchmark ${e.meanExcess === undefined ? 'n/a' : pct(e.meanExcess)}, ${pct(e.positiveShare!)} positive (no interval computed)`;
    out.push(`  ${e.strategy.padEnd(7)} recorded ${e.recorded}, actionable ${e.actionable}, scored ${e.scored}${scored}`);
  }
  if (d.equityOrders) {
    head('EQUITY ORDERS', d.equityOrders);
    for (const o of d.equityOrders.rows) out.push(`  ${`${o.mode} / ${o.strategy}`.padEnd(18)} round trips ${o.roundTrips} (${share(o.wins, o.roundTrips)} won)  realized ${usd(o.realizedUsd)}  open ${o.open}, cost ${usd(o.openCostUsd)}`);
  }

  if (d.bands) {
    head('PRICE BANDS, share inside the 10–90% band (80% is right)', d.bands);
    for (const b of d.bands.rows) out.push(`  ${b.model.padEnd(18)} ${String(b.horizonMin).padStart(5)} min  ${pct(b.coverage).padStart(6)} of ${b.scored} on ${b.markets} markets  mean width ${(100 * b.meanWidth).toFixed(1)}¢`);
  }
  if (d.reflexes) {
    head('REFLEXES', d.reflexes);
    for (const x of d.reflexes.rows) out.push(`  ${x.key.padEnd(24)} v${x.version} ${x.provider.padEnd(9)} ${x.brier === undefined ? 'nothing resolved' : `Brier ${x.brier.toFixed(3)}, ${pct(x.hitRate!)} right, n=${x.resolved}`}  coach trials: ${x.trialsKept} kept, ${x.trialsReverted} reverted`);
  }
  if (d.feeds) {
    head('NEWS FEEDS', d.feeds);
    for (const f of d.feeds.rows) out.push(`  ${f.feed.slice(0, 40).padEnd(40)} ${String(f.itemsDay).padStart(4)} items/day  median lag ${f.medianLagSec === undefined ? 'n/a' : duration(f.medianLagSec)}${f.failingSince ? `  FAILING since ${f.failingSince} (${f.consecutiveFailures} polls)` : ''}`);
  }
  for (const x of EXTRA_SECTIONS) {
    const s = d.extra[x.id];
    if (!s) continue;
    head(x.title, s);
    out.push(...x.render(s));
  }
  out.push('', 'A strategy has shown an edge only when its record is long enough for the interval to exclude zero.');
  return out.join('\n');
}

/** The same facts in a message short enough for a phone and for every channel's limit. */
export function renderDigest(d: ReportData): string {
  const out = [`Daily report ${d.generatedAt.slice(0, 10)}`];
  if (d.haltAll) out.push('GLOBAL HALT IS ON');
  const modes = groupBy(d.positions.rows, r => r.mode);
  if (modes.length === 0) out.push('Results: no trades yet.');
  for (const [mode, rows] of modes) {
    const total = (k: 'closed' | 'open' | 'closedDay' | 'realizedUsd' | 'unrealizedUsd' | 'realizedDayUsd') => sum(rows.map(r => r[k]));
    out.push('', `Results, ${mode} (after fees)`, `Last 24 h: ${total('closedDay')} closed, ${usd(total('realizedDayUsd'))}`, `All time: ${total('closed')} closed, ${usd(total('realizedUsd'))}; ${total('open')} open at ${usd(total('unrealizedUsd'))}`);
    for (const r of rows) out.push(`  ${r.strategy}: ${usd(r.realizedUsd)} on ${r.closed} closed`);
  }
  const r = d.readiness;
  out.push('', r.ready ? 'Live gate: ready' : `Live gate: not ready. ${r.reasons.slice(0, 2).join('; ')}`);
  // the evidence so far, not an income: a long list would only invite adding it up
  if (d.shadow) {
    out.push('', 'Estimates, not results');
    for (const s of d.shadow.rows.slice(0, 4)) out.push(`  shadow quoting, ${s.policy}: ${usd(s.netUsd)} over ${s.marketDays.toFixed(2)} market-days`);
  }
  const attention = [
    ...d.sessions.rows.filter(s => s.status === 'paused' || s.status === 'killed').map(s => `session "${s.name.slice(0, 40)}" is ${s.status}${s.statusReason ? `: ${s.statusReason.slice(0, 80)}` : ''}`),
    ...(d.feeds?.rows ?? []).filter(f => f.failingSince && Date.parse(d.generatedAt) - Date.parse(f.failingSince) >= DAY_MS).map(f => `feed ${f.feed.slice(0, 60)} has failed for over a day`),
  ];
  if (attention.length) out.push('', 'Needs a look', ...attention.slice(0, 6).map(a => `  ${a}`));
  if (attention.length > 6) out.push(`  and ${attention.length - 6} more`);
  const text = out.join('\n');
  return text.length <= 1900 ? text : `${text.slice(0, 1880)}\n(cut short)`;
}

/** UTC day number once the digest hour has passed, else undefined: one ledger key per day. */
export function digestDay(nowMs: number, hourUtc = config.digest.hourUtc): number | undefined {
  if (!(hourUtc >= 0 && hourUtc < 24)) return undefined;
  return nowMs % DAY_MS >= hourUtc * 3_600_000 ? Math.floor(nowMs / DAY_MS) : undefined;
}

export const digest: Handler = async ctx => {
  const delivered = await ctx.alerts.send('digest', renderDigest(buildReportData(ctx.conn)));
  // shows up as a failed task; it is not retried, because a second message is worse than none
  if (delivered === 0) throw new Error('digest reached no channel');
  return { result: { delivered } };
};

if (process.argv[1]?.endsWith('report.ts')) {
  connectStdb()
    .then(({ conn }) => {
      const data = buildReportData(conn);
      console.log(process.argv.includes('--json') ? JSON.stringify(data, null, 2) : renderReport(data));
      process.exit(0);
    })
    .catch(err => {
      console.error(String(err));
      process.exit(1);
    });
}
