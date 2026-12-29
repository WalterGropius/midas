// The long-dated YES premium: does YES cost more than it happens in markets
// that run for months, and would an account have survived collecting it?
//
// The rule was fixed on 2026-12-21 (scripts/strategy/deadline-no.mjs) before
// its first test and must not be tuned here: a changed number is a new rule
// and needs a new pre-registration. Buy NO at the first 12-hour midpoint at
// least 48 h after the market opened, hold to resolution.
//
// The mean says nothing about the path. Losses arrive in weeks and wins in
// months, so the same trades are also run through the engine's own limits and
// drawdown switch (risk.ts).
import type { PriceTape, ResolvedMarket } from './backtest';
import { mulberry32, shuffle } from './rng';
import { circuitBreaker, DEFAULT_RISK, maxStakeUsd, type AccountState, type RiskLimits } from './risk';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const PREMIUM_RULE = {
  minAgeMs: 48 * HOUR_MS,
  minMid: 0.1,
  maxMid: 0.9,
  minDaysLeft: 45,
  minPrices: 3,
  /** final volume: known only afterwards, a stated bias of the backtest */
  minVolumeUsd: 5_000,
  /** no entry in the last half day: the rule's one look at the future, reported as its own row */
  closeBufferMs: 12 * HOUR_MS,
};

export interface PremiumMarket extends ResolvedMarket {
  startMs: number;
  volumeUsd: number;
  negRisk: boolean;
  /** outcomes are literally Yes and No, so "YES" has a meaning */
  yesNo: boolean;
}

export interface PremiumEntry {
  market: string;
  event: string;
  category: string;
  tMs: number;
  closedMs: number;
  /** YES midpoint at entry */
  mid: number;
  payoutYes: number;
  feeRate: number;
  volumeUsd: number;
  daysHeld: number;
  tape: PriceTape;
}

export type PremiumDrop = 'not yes/no' | 'neg-risk' | 'sports' | 'no entry' | 'closed within 12 h' | 'price' | 'horizon' | 'untraded' | 'volume';

export interface PremiumVariant {
  minAgeMs?: number;
  /** the control population: neg-risk markets under the otherwise unchanged rule */
  negRisk?: boolean;
  minVolumeUsd?: number;
  closeBufferMs?: number;
}

/** The entry the rule makes in this market, or why it makes none. */
export function premiumEntry(m: PremiumMarket, v: PremiumVariant = {}): PremiumEntry | PremiumDrop {
  const r = { ...PREMIUM_RULE, negRisk: false, ...v };
  if (!m.yesNo) return 'not yes/no';
  if (m.negRisk !== r.negRisk) return 'neg-risk';
  if (m.sports) return 'sports';
  const pt = m.tape.after(m.startMs + r.minAgeMs - 1)[0];
  if (!pt || pt.tMs >= m.closedMs) return 'no entry';
  if (pt.tMs >= m.closedMs - r.closeBufferMs) return 'closed within 12 h';
  if (pt.p < r.minMid || pt.p > r.maxMid) return 'price';
  if (m.endMs - pt.tMs < r.minDaysLeft * DAY_MS) return 'horizon';
  if (new Set(m.tape.window(-Infinity, pt.tMs).map(x => x.p)).size < r.minPrices) return 'untraded';
  if (m.volumeUsd < r.minVolumeUsd) return 'volume';
  return {
    market: m.id,
    event: m.event,
    category: m.category,
    tMs: pt.tMs,
    closedMs: m.closedMs,
    mid: pt.p,
    payoutYes: m.payoutYes,
    feeRate: m.feeRate,
    volumeUsd: m.volumeUsd,
    daysHeld: (m.closedMs - pt.tMs) / DAY_MS,
    tape: m.tape,
  };
}

/** What one NO share costs: the midpoint, a half-spread, and the taker fee. */
export function premiumCost(e: Pick<PremiumEntry, 'mid' | 'feeRate'>, halfSpread: number, feeRate = e.feeRate): number {
  return 1 - e.mid + halfSpread + feeRate * e.mid * (1 - e.mid);
}

/** Profit of one NO share held to resolution. */
export function premiumNet(e: PremiumEntry, halfSpread: number, feeRate = e.feeRate): number {
  return 1 - e.payoutYes - premiumCost(e, halfSpread, feeRate);
}

// ───────────────────────── the account behind the rule ─────────────────────────

/** A position the rule would open, with everything the account later learns about it. */
export interface HoldTrade {
  /** one position per event at a time */
  event: string;
  tMs: number;
  closedMs: number;
  /** dollars per share, fee included */
  cost: number;
  /** dollars per share at resolution */
  payout: number;
  /** midpoint of the side held, as known at that moment */
  markAt: (tMs: number) => number | undefined;
}

export interface HoldRun {
  /** the drawdown switch closed the account */
  fired: boolean;
  firedAfterDays?: number;
  maxDrawdown: number;
  taken: number;
  /** offered while the limits left less than half a position */
  skipped: number;
  finalEquity: number;
}

/**
 * Trades through one account of $1 under the engine's limits, marking twice a
 * day. A hold strategy never sells, so the only ways out are the resolution
 * and the switch. `markAtCost` values open positions at what was paid.
 */
export function simulateHolds(trades: HoldTrade[], fromMs: number, toMs: number, limits: RiskLimits, markAtCost = false): HoldRun {
  const offers = trades.filter(t => t.tMs >= fromMs && t.tMs < toMs).sort((a, b) => a.tMs - b.tMs);
  const open = new Map<string, { trade: HoldTrade; shares: number; mark: number }>();
  let cash = 1;
  let peak = 1;
  let dayStart = 1;
  let maxDrawdown = 0;
  let taken = 0;
  let skipped = 0;
  let next = 0;
  let equity = 1;
  for (let now = fromMs; now <= toMs; now += DAY_MS / 2) {
    let exposure = 0;
    for (const [event, h] of open) {
      if (h.trade.closedMs <= now) {
        cash += h.shares * h.trade.payout;
        open.delete(event);
        continue;
      }
      if (!markAtCost) h.mark = h.trade.markAt(now) ?? h.mark;
      exposure += h.shares * h.mark;
    }
    equity = cash + exposure;
    peak = Math.max(peak, equity);
    if ((now - fromMs) % DAY_MS === 0) dayStart = equity;
    maxDrawdown = Math.max(maxDrawdown, 1 - equity / peak);
    const acct = (): AccountState => ({ equityUsd: equity, cashUsd: cash, peakEquityUsd: peak, dayStartEquityUsd: dayStart, exposureUsd: exposure, openPositions: open.size, exposureInMarketUsd: 0 });
    const breaker = circuitBreaker(acct(), limits);
    if (breaker === 'drawdown') return { fired: true, firedAfterDays: (now - fromMs) / DAY_MS, maxDrawdown, taken, skipped, finalEquity: equity };
    for (; next < offers.length && offers[next].tMs <= now; next++) {
      const t = offers[next];
      if (t.closedMs <= now || open.has(t.event)) continue;
      const room = open.size < limits.maxOpenPositions && breaker === 'none' ? maxStakeUsd(acct(), limits).usd : 0;
      if (room < 0.5 * limits.maxPositionPct * equity) {
        skipped++;
        continue;
      }
      const shares = room / t.cost;
      const mark = markAtCost ? t.cost : (t.markAt(now) ?? t.cost);
      open.set(t.event, { trade: t, shares, mark });
      cash -= room;
      exposure += shares * mark;
      equity = cash + exposure;
      taken++;
    }
  }
  return { fired: false, maxDrawdown, taken, skipped, finalEquity: equity };
}

export interface SwitchOptions {
  /** share of equity per position */
  size: number;
  runs?: number;
  days?: number;
  /** a run starts on a random day in [startFromMs, startToMs] */
  startFromMs: number;
  startToMs: number;
  seed?: number;
  limits?: Partial<RiskLimits>;
  markAtCost?: boolean;
}

export interface SwitchRow {
  size: number;
  runs: number;
  /** share of runs the drawdown switch ended */
  fired: number;
  medianDaysToFire?: number;
  medianMaxDrawdown: number;
  p95MaxDrawdown: number;
  medianTaken: number;
  /** one run's final equity on $1, median over the runs */
  medianFinal: number;
}

const quantile = (xs: number[], p: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN;
};

/**
 * How often the switch fires. Each run draws a start day and resamples whole
 * events with replacement, keeping every trade on its real dates, so losses
 * that came together in history stay together. An event drawn twice counts as
 * two positions, which is what makes an unlucky draw unlucky.
 */
export function switchFrequency(trades: HoldTrade[], o: SwitchOptions): SwitchRow {
  const byEvent = new Map<string, HoldTrade[]>();
  for (const t of trades) byEvent.set(t.event, [...(byEvent.get(t.event) ?? []), t]);
  const events = [...byEvent.values()];
  const limits: RiskLimits = { ...DEFAULT_RISK, maxOpenPositions: Infinity, ...o.limits, maxPositionPct: o.size };
  const rng = mulberry32(o.seed ?? 42);
  const startDays = Math.floor((o.startToMs - o.startFromMs) / DAY_MS) + 1;
  const runs: HoldRun[] = [];
  for (let i = 0; i < (o.runs ?? 1000); i++) {
    const from = o.startFromMs + Math.floor(rng() * startDays) * DAY_MS;
    const drawn = events.flatMap((_, k) => events[Math.floor(rng() * events.length)].map(t => ({ ...t, event: `${t.event}#${k}` })));
    // same-moment offers come in no particular order
    runs.push(simulateHolds(shuffle(rng, drawn), from, from + (o.days ?? 365) * DAY_MS, limits, o.markAtCost));
  }
  const fired = runs.filter(r => r.fired);
  return {
    size: o.size,
    runs: runs.length,
    fired: fired.length / Math.max(1, runs.length),
    medianDaysToFire: fired.length ? quantile(fired.map(r => r.firedAfterDays!), 0.5) : undefined,
    medianMaxDrawdown: quantile(runs.map(r => r.maxDrawdown), 0.5),
    p95MaxDrawdown: quantile(runs.map(r => r.maxDrawdown), 0.95),
    medianTaken: quantile(runs.map(r => r.taken), 0.5),
    medianFinal: quantile(runs.map(r => r.finalEquity), 0.5),
  };
}

/** Fixed before the out-of-time data was read. */
export const PREMIUM_KILL = { size: 0.01, maxFiredShare: 0.25 };

export interface PremiumVerdict {
  /** the net interval at a 1¢ half-spread excludes zero */
  replicated: boolean;
  /** largest tested size whose runs trip the switch in at most a quarter of cases */
  safeSize?: number;
  text: string;
}

export function premiumVerdict(net: { n: number; low: number; high: number }, sizes: Pick<SwitchRow, 'size' | 'fired'>[]): PremiumVerdict {
  const replicated = net.n > 0 && net.low > 0;
  const safeSize = sizes.filter(s => s.fired <= PREMIUM_KILL.maxFiredShare).sort((a, b) => b.size - a.size)[0]?.size;
  const at = sizes.find(s => s.size === PREMIUM_KILL.size);
  const drawdown =
    at === undefined
      ? 'the drawdown switch was not simulated'
      : at.fired <= PREMIUM_KILL.maxFiredShare
        ? `the drawdown switch fires in ${(100 * at.fired).toFixed(1)}% of runs at 1% a position`
        : `the drawdown switch fires in ${(100 * at.fired).toFixed(1)}% of runs at 1% a position; ${safeSize === undefined ? 'no tested size keeps it under 25%' : `it stays under 25% at ${100 * safeSize}%`}`;
  return { replicated, safeSize, text: `${net.n === 0 ? 'no data' : replicated ? 'replicated' : 'did not replicate'}; ${drawdown}` };
}
