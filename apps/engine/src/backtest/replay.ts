// Reaction and value, replayed: stored signals through the live playbooks
// (trade/strategies.ts, unchanged) against prices as they stood when each
// signal was written, then followed forward to the planned exit or the payout.
//
// The replay reads what the engine stored and never asks a model or the graph
// anything. That is what keeps it point-in-time: a signal already contains
// the memory its forecasters saw, and re-asking today would need `asOfMs` on
// every retrieval and a model that has not read the news since.
import {
  DEFAULT_READINESS_RULES,
  DEFAULT_RISK,
  eventDayBootstrap,
  preNewsMedian,
  PriceTape,
  reason,
  replayExit,
  type EventDayInterval,
  type ReplayExit,
  type RiskLimits,
  type TapePoint,
  utcDay,
} from '@midas/core';
import type { Market, Signal } from '@midas/stdb-bindings/types';
import { logger } from '../log';
import type { Conn } from '../stdb';
import { takerFee } from '../trade/executor';
import { STRATEGIES, type Candidate } from '../trade/strategies';
import { limiter } from '../util/async';
import { msFromTs } from '../util/time';
import { windowHistory } from './history';
import type { BacktestRun } from './store';

const log = logger('backtest');
const STAKE_USD = 100;
/** Resampling a handful of trades returns those trades, however lucky they were: below this many events or days no interval is given. */
const { minEvents: MIN_EVENTS, minDays: MIN_DAYS } = DEFAULT_READINESS_RULES;
/** A price older than this is not where the market was. */
const MAX_PRICE_AGE_MS = 60 * 60_000;

export interface ReplayCase {
  signal: Signal;
  market: Market;
  /** publication time of the news behind the signal */
  newsMs: number;
  tape: PriceTape;
  settled?: { tMs: number; payoutYes: number };
  /** share of the swarm on each side is part of the value gate (decide.ts); empty = not stored */
  forecasts: number[];
}

export interface ReplayTrade {
  signalRef: string;
  market: string;
  event: string;
  outcome: 'YES' | 'NO';
  entryMs: number;
  entry: number;
  exit: ReplayExit;
  pnlUsd: number;
}

export type ReplayOutcome = { kind: 'no-price' } | { kind: 'no-candidate' } | { kind: 'blocked'; reasons: string[] } | { kind: 'no-exit' } | { kind: 'trade'; trade: ReplayTrade };

/** What the playbook would have proposed at the moment the signal was written. */
export function decideAsOf(strategy: string, c: ReplayCase, halfSpread: number, risk: RiskLimits): Candidate | undefined | 'no-price' {
  const nowMs = msFromTs(c.signal.createdAt);
  const mid = c.tape.at(nowMs, MAX_PRICE_AGE_MS);
  if (mid === undefined || mid <= halfSpread || mid >= 1 - halfSpread) return 'no-price';
  const st = STRATEGIES.find(s => s.id === strategy);
  if (!st) throw new Error(`unknown strategy "${strategy}"`);
  const cand = st.propose({
    market: c.market,
    signal: c.signal,
    risk,
    mode: c.signal.layer === 'reflex' ? 'reflex' : 'signal',
    mid,
    spread: 2 * halfSpread,
    newsMs: c.newsMs,
    preNewsMids: [preNewsMedian(c.tape, c.newsMs)],
    nowMs,
  });
  if (cand && strategy === 'value' && c.forecasts.length >= 3) {
    const same = c.forecasts.filter(p => (cand.outcome === 'YES' ? p > mid : p < mid)).length / c.forecasts.length;
    if (same < 0.7) cand.reasons.push(reason('forecaster_split', `only ${Math.round(100 * same)}% of forecasters agree on the side`));
  }
  return cand;
}

export function replayCase(strategy: string, c: ReplayCase, halfSpread: number, risk: RiskLimits = DEFAULT_RISK): ReplayOutcome {
  const cand = decideAsOf(strategy, c, halfSpread, risk);
  if (cand === 'no-price') return { kind: 'no-price' };
  if (!cand) return { kind: 'no-candidate' };
  if (cand.reasons.length > 0) return { kind: 'blocked', reasons: cand.reasons.map(r => r.text) };
  const entryMs = msFromTs(c.signal.createdAt);
  // Always charged as a taker: whether a resting order would have filled
  // cannot be told from prices, and assuming it did flatters the result.
  const entry = (cand.outcome === 'YES' ? cand.mid : 1 - cand.mid) + halfSpread;
  const exit = replayExit(c.tape, entryMs, { outcome: cand.outcome, entry, targetPrice: cand.plan.targetPrice, stopPrice: cand.plan.stopPrice, timeStopMs: cand.plan.timeStopMs }, halfSpread, c.settled);
  if (!exit) return { kind: 'no-exit' };
  const shares = STAKE_USD / (entry + takerFee(c.market, 1, entry));
  const exitFee = exit.why === 'resolved' ? 0 : takerFee(c.market, shares, exit.price);
  return {
    kind: 'trade',
    trade: {
      signalRef: c.signal.ref,
      market: c.market.conditionId,
      event: c.market.eventId || c.market.conditionId,
      outcome: cand.outcome,
      entryMs,
      entry,
      exit,
      pnlUsd: shares * exit.price - exitFee - STAKE_USD,
    },
  };
}

export interface ReplayDetail {
  signals: number;
  replayed: number;
  noPrice: number;
  noCandidate: number;
  blocked: number;
  /** how often each gate was the reason, digits removed */
  blockedBy: Record<string, number>;
  exits: Record<string, number>;
  /** low and high are absent below MIN_EVENTS and MIN_DAYS */
  perTrade: Omit<EventDayInterval, 'low' | 'high'> & Partial<Pick<EventDayInterval, 'low' | 'high'>>;
  halfSpread: number;
  stakeUsd: number;
  notReconstructed: string[];
}

const NOT_RECONSTRUCTED = [
  'the order book: entries and exits pay the midpoint plus or minus one stated half-spread, at any size',
  'maker fills: value orders that would have rested are charged as takers',
  'the market row as it was: its fee, end date and tick size are the latest ones stored',
  'the gates that read the session: circuit breakers, cash, exposure, event-cluster cap, an open or resting position on the market',
  'the independent-confirmation count and the noise-band gate, which read rows that are pruned within days',
  'the System-1 exit reflex: positions close only on target, stop, time or resolution',
  'position sizing: every trade stakes the same amount',
];

export function summarize(strategy: string, outcomes: ReplayOutcome[], halfSpread: number, fromMs: number, toMs: number): { run: BacktestRun; detail: ReplayDetail; trades: ReplayTrade[] } {
  const trades = outcomes.filter((o): o is Extract<ReplayOutcome, { kind: 'trade' }> => o.kind === 'trade').map(o => o.trade);
  const count = (k: ReplayOutcome['kind']) => outcomes.filter(o => o.kind === k).length;
  const tally = (xs: string[]) => {
    const m: Record<string, number> = {};
    for (const x of xs) m[x] = (m[x] ?? 0) + 1;
    return m;
  };
  const { low, high, ...point } = eventDayBootstrap(trades.map(t => ({ market: t.market, event: t.event, day: utcDay(t.entryMs), value: t.pnlUsd })));
  const perTrade: ReplayDetail['perTrade'] = point.events >= MIN_EVENTS && point.days >= MIN_DAYS ? { ...point, low, high } : point;
  const detail: ReplayDetail = {
    signals: outcomes.length,
    replayed: outcomes.length - count('no-price'),
    noPrice: count('no-price'),
    noCandidate: count('no-candidate'),
    blocked: count('blocked'),
    blockedBy: tally(outcomes.flatMap(o => (o.kind === 'blocked' ? o.reasons.map(r => r.replace(/[-\d.]+/g, '#').slice(0, 60)) : []))),
    exits: tally(trades.map(t => t.exit.why)),
    perTrade,
    halfSpread,
    stakeUsd: STAKE_USD,
    notReconstructed: NOT_RECONSTRUCTED,
  };
  return {
    run: {
      strategy,
      params: { halfSpread, stakeUsd: STAKE_USD, risk: DEFAULT_RISK },
      fromMs,
      toMs,
      trades: trades.length,
      markets: point.markets,
      events: point.events,
      pnlUsd: perTrade.mean * trades.length,
      pnlLowUsd: perTrade.low === undefined ? undefined : perTrade.low * trades.length,
      pnlHighUsd: perTrade.high === undefined ? undefined : perTrade.high * trades.length,
      detail,
    },
    detail,
    trades,
  };
}

/** Stored bars while they last; the venue's history for signals older than the retention. */
async function tapeFor(conn: Conn, m: Market, fromMs: number, toMs: number): Promise<PriceTape> {
  const bars: TapePoint[] = [];
  // a bar carries its minute's close, so it is known one minute after its stamp
  for (const b of conn.db.priceBar.conditionId.filter(m.conditionId)) bars.push({ tMs: msFromTs(b.ts) + 60_000, p: b.close });
  const first = bars.reduce((lo, b) => Math.min(lo, b.tMs), Infinity);
  if (first <= fromMs || !m.conditionId.startsWith('0x')) return new PriceTape(bars);
  const { points } = await windowHistory(m.yesTokenId, fromMs, Math.min(toMs, first));
  return new PriceTape([...points, ...bars]);
}

export async function runReplay(conn: Conn, strategy: 'reaction' | 'value', o: { fromMs: number; toMs: number; halfSpread: number }): Promise<{ run: BacktestRun; detail: ReplayDetail; trades: ReplayTrade[] }> {
  const signals = [...conn.db.signal.iter()].filter(s => {
    const t = msFromTs(s.createdAt);
    return t >= o.fromMs && t < o.toMs;
  });
  const byMarket = new Map<string, Signal[]>();
  for (const s of signals) byMarket.set(s.conditionId, [...(byMarket.get(s.conditionId) ?? []), s]);
  const gate = limiter(6);
  const outcomes = (
    await Promise.all(
      [...byMarket].map(([cid, ss]) =>
        gate(async (): Promise<ReplayOutcome[]> => {
          const market = conn.db.market.conditionId.find(cid);
          if (!market) return ss.map(() => ({ kind: 'no-price' }));
          const from = Math.min(...ss.map(s => msFromTs(s.createdAt))) - 6 * 3_600_000;
          let tape: PriceTape;
          try {
            tape = await tapeFor(conn, market, from, Date.now());
          } catch (err) {
            log.warn('no history', { market: cid.slice(0, 10), err: String(err).slice(0, 120) });
            return ss.map(() => ({ kind: 'no-price' }));
          }
          // the row is last written when the resolution is recorded
          const settled = market.resolved && market.outcomeYes !== undefined ? { tMs: msFromTs(market.updatedAt), payoutYes: market.outcomeYes } : undefined;
          return ss.map(signal => {
            const news = conn.db.newsItem.id.find(signal.newsId);
            return replayCase(
              strategy,
              {
                signal,
                market,
                newsMs: msFromTs(news ? news.publishedAt : signal.createdAt),
                tape,
                settled,
                forecasts: [...conn.db.agentForecast.signalId.filter(signal.id)].map(f => f.probYes),
              },
              o.halfSpread
            );
          });
        })
      )
    )
  ).flat();
  return summarize(strategy, outcomes, o.halfSpread, o.fromMs, o.toMs);
}

export function replayTable(strategy: string, r: { detail: ReplayDetail; trades: ReplayTrade[] }): string {
  const d = r.detail;
  const usd = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;
  const out = [`${strategy.toUpperCase()} — ${d.signals} stored signals, ${d.replayed} with a price at decision time, half-spread ${(100 * d.halfSpread).toFixed(2)}¢, $${d.stakeUsd} a trade`];
  out.push(`  no candidate ${d.noCandidate}, blocked ${d.blocked}, traded ${r.trades.length}`);
  for (const [why, n] of Object.entries(d.blockedBy).sort((a, b) => b[1] - a[1]).slice(0, 8)) out.push(`    ${String(n).padStart(5)} × ${why}`);
  if (r.trades.length === 0) out.push('  No trades: there is nothing to say about an edge.');
  else {
    const { mean, low, high, n, events, days } = d.perTrade;
    const interval = low === undefined || high === undefined ? '' : ` [${usd(low)}, ${usd(high)}]`;
    out.push(`  per trade ${usd(mean)}${interval} after fees, n=${n} trades on ${events} events and ${days} days; exits ${JSON.stringify(d.exits)}`);
    out.push(`  ${low === undefined ? `Too few events or days for an interval (${events}/${MIN_EVENTS} events, ${days}/${MIN_DAYS} days): no edge can be claimed.` : low > 0 ? 'The interval lies above zero.' : 'No edge shown: the interval includes zero or lies below it.'}`);
  }
  out.push('Not reconstructed:', ...d.notReconstructed.map(x => `  - ${x}`));
  return out.join('\n');
}
