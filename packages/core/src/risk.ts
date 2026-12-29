// Risk gates. Deterministic, boring, and always consulted before an order.
// Risk of ruin ends the game; everything here exists to keep playing.
import { reason, type Reason } from './reasons';

/** A strategy's share of capital: at most `maxPct` of equity may be committed to it. */
export interface StrategyCap {
  strategy: string;
  maxPct: number;
}

export interface RiskLimits {
  kellyFraction: number;
  maxPositionPct: number;
  maxGrossExposurePct: number;
  maxDailyLossPct: number;
  maxDrawdownPct: number;
  minEdge: number;
  maxSpread: number;
  modelTrust: number;
  maxOpenPositions: number;
  strategy: string;
}

// No strategy has a paper record yet, so none may take the whole gross budget:
// the two forecast strategies get half of it each, the structural ones less.
// Raise a cap when the readiness evidence for that strategy exists. Stored next
// to a session's risk limits, not inside them; an empty list means no budgets.
export const DEFAULT_STRATEGY_CAPS: StrategyCap[] = [
  { strategy: 'reaction', maxPct: 0.2 },
  { strategy: 'value', maxPct: 0.2 },
  { strategy: 'arb', maxPct: 0.1 },
  { strategy: 'carry', maxPct: 0.1 },
];

// Defaults follow the research notes (docs/RESEARCH.md): quarter Kelly on a
// market-blended probability, small per-market caps, 40% gross, stop new risk
// at a 15% drawdown, model weight ≈0.25 against the market price.
export const DEFAULT_RISK: RiskLimits = {
  kellyFraction: 0.25,
  maxPositionPct: 0.03,
  maxGrossExposurePct: 0.4,
  maxDailyLossPct: 0.05,
  maxDrawdownPct: 0.15,
  minEdge: 0.02,
  maxSpread: 0.05,
  modelTrust: 0.25,
  maxOpenPositions: 15,
  strategy: 'both',
};

export const RISK_PRESETS: Record<'conservative' | 'balanced' | 'aggressive', RiskLimits> = {
  conservative: { ...DEFAULT_RISK, kellyFraction: 0.15, maxPositionPct: 0.02, maxGrossExposurePct: 0.25, maxDrawdownPct: 0.1, minEdge: 0.03, modelTrust: 0.2 },
  balanced: DEFAULT_RISK,
  aggressive: { ...DEFAULT_RISK, kellyFraction: 0.35, maxPositionPct: 0.06, maxGrossExposurePct: 0.6, maxDailyLossPct: 0.08, maxDrawdownPct: 0.25, minEdge: 0.015, modelTrust: 0.35 },
};

export interface AccountState {
  equityUsd: number;
  cashUsd: number;
  peakEquityUsd: number;
  dayStartEquityUsd: number;
  /** current market value of open positions */
  exposureUsd: number;
  openPositions: number;
  /** exposure already held in the market being considered */
  exposureInMarketUsd: number;
}

export type Breaker = 'none' | 'daily_loss' | 'drawdown';

export function circuitBreaker(acct: AccountState, limits: RiskLimits): Breaker {
  if (acct.peakEquityUsd > 0 && (acct.peakEquityUsd - acct.equityUsd) / acct.peakEquityUsd >= limits.maxDrawdownPct) {
    return 'drawdown';
  }
  if (
    acct.dayStartEquityUsd > 0 &&
    (acct.dayStartEquityUsd - acct.equityUsd) / acct.dayStartEquityUsd >= limits.maxDailyLossPct
  ) {
    return 'daily_loss';
  }
  return 'none';
}

/** Largest additional stake in this market that every limit still allows. */
export function maxStakeUsd(acct: AccountState, limits: RiskLimits): { usd: number; binding: string } {
  const perMarket = limits.maxPositionPct * acct.equityUsd - acct.exposureInMarketUsd;
  const gross = limits.maxGrossExposurePct * acct.equityUsd - acct.exposureUsd;
  const cash = acct.cashUsd;
  const candidates: [number, string][] = [
    [perMarket, 'max position'],
    [gross, 'gross exposure'],
    [cash, 'cash'],
  ];
  // Fail closed: a limit that cannot be evaluated allows nothing.
  for (const c of candidates) if (!Number.isFinite(c[0])) return { usd: 0, binding: `${c[1]} (not a number)` };
  let best: [number, string] = candidates[0];
  for (const c of candidates) if (c[0] < best[0]) best = c;
  return { usd: Math.max(0, best[0]), binding: best[1] };
}

/**
 * Dollars a strategy may still commit under its own cap. Infinity when it has
 * no cap; 0 when the cap is used up or cannot be evaluated.
 */
export function strategyRoom({
  caps,
  bankrollUsd,
  openByStrategy,
  strategy,
}: {
  caps: readonly StrategyCap[] | undefined;
  bankrollUsd: number;
  /** capital already committed, by strategy id */
  openByStrategy: Readonly<Record<string, number>>;
  strategy: string;
}): number {
  const mine = (caps ?? []).filter(c => c.strategy === strategy);
  if (mine.length === 0) return Infinity;
  const open = openByStrategy[strategy] ?? 0;
  // listed twice: every entry must hold, so the smallest room counts
  const rooms = mine.map(c => c.maxPct * bankrollUsd - open);
  // Fail closed: a cap that cannot be evaluated allows nothing.
  if (!rooms.every(Number.isFinite)) return 0;
  return Math.max(0, Math.min(...rooms));
}

export interface PreTradeCheck {
  marketActive: boolean;
  priceAgeSec: number;
  spread: number;
  haltAll: boolean;
  sessionRunning: boolean;
  isNewPosition: boolean;
  /** the strategy asking, the session's caps, and what each strategy has committed */
  budget?: { strategy: string; caps: readonly StrategyCap[] | undefined; openByStrategy: Readonly<Record<string, number>> };
}

export function preTradeReasons(acct: AccountState, limits: RiskLimits, chk: PreTradeCheck): Reason[] {
  const reasons: Reason[] = [];
  if (chk.haltAll) reasons.push(reason('halt', 'global halt is on'));
  if (!chk.sessionRunning) reasons.push(reason('session_not_running', 'session not running'));
  if (!chk.marketActive) reasons.push(reason('market_inactive', 'market not active'));
  if (chk.priceAgeSec > 90) reasons.push(reason('stale_price', `stale price (${Math.round(chk.priceAgeSec)}s old)`));
  if (chk.spread > limits.maxSpread) reasons.push(reason('spread_wide', `spread ${chk.spread.toFixed(3)} > ${limits.maxSpread}`));
  if (chk.isNewPosition && acct.openPositions >= limits.maxOpenPositions) reasons.push(reason('max_positions', 'max open positions reached'));
  if (chk.budget && !(strategyRoom({ bankrollUsd: acct.equityUsd, ...chk.budget }) > 0)) {
    const used = (chk.budget.openByStrategy[chk.budget.strategy] ?? 0).toFixed(0);
    reasons.push(reason('strategy_budget', `strategy budget: ${chk.budget.strategy} has used its share of capital ($${used} committed)`));
  }
  const breaker = circuitBreaker(acct, limits);
  if (breaker !== 'none') reasons.push(reason('circuit_breaker', `circuit breaker: ${breaker}`));
  return reasons;
}
