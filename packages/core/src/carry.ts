// Near-certain "bond" positions: buy the 95–99¢ side and hold to resolution.
//
// The yield is thin — favourites were measured at about +0.3% to +0.8% per
// trade — and the payoff is lopsided: a win earns 1 − cost, a loss takes the
// whole stake, so one wrong resolution erases dozens of wins. Everything here
// is therefore stated against the break-even win probability, and sizing
// treats the full stake as the loss and budgets for several positions
// resolving wrong together (they are rarely independent).
import { annualizedReturn } from './arb';

export interface CarryLimits {
  minPrice: number;
  maxPrice: number;
  minDays: number;
  maxDays: number;
  /** simple annualized yield after fees */
  minYieldAnnual: number;
  /** assumed win probability must exceed break-even by this much */
  minMargin: number;
  allowSports: boolean;
}

export const DEFAULT_CARRY_LIMITS: CarryLimits = {
  minPrice: 0.95,
  maxPrice: 0.99,
  minDays: 2,
  maxDays: 60,
  minYieldAnnual: 0.05,
  minMargin: 0.005,
  allowSports: false,
};

const validPrice = (p: number) => Number.isFinite(p) && p > 0 && p < 1;
const validFee = (f: number) => Number.isFinite(f) && f >= 0;

/** Cost of one share: price plus the taker fee (feeRate 0 when resting as maker). 0 if invalid. */
export function carryCostPerShare(price: number, feeRate = 0): number {
  if (!validPrice(price) || !validFee(feeRate)) return 0;
  return price + feeRate * price * (1 - price);
}

/** Return on cost if the position resolves in our favour. */
export function carryNetYield(price: number, feeRate = 0): number {
  const cost = carryCostPerShare(price, feeRate);
  // a fee large enough to push cost past the $1 payout is a loss even on a win
  return cost > 0 ? (1 - cost) / cost : 0;
}

/** Simple (non-compounded) annualized yield; holding periods under a day count as one day. */
export function carryAnnualYield(price: number, days: number, feeRate = 0): number {
  if (!(Number.isFinite(days) && days > 0)) return 0;
  return annualizedReturn(carryNetYield(price, feeRate), days);
}

/**
 * Win probability at which the position has zero expected value: the cost of
 * a share that pays $1. Invalid inputs give 1 — a bar nothing clears — rather
 * than 0, which would read as "always profitable".
 */
export function carryBreakEvenProb(price: number, feeRate = 0): number {
  const cost = carryCostPerShare(price, feeRate);
  return cost > 0 ? Math.min(1, cost) : 1;
}

/** Assumed win probability minus break-even, in probability points. */
export function carryMargin(winProb: number, price: number, feeRate = 0): number {
  if (!(Number.isFinite(winProb) && winProb >= 0 && winProb <= 1)) return 0;
  if (carryCostPerShare(price, feeRate) === 0) return 0;
  return winProb - carryBreakEvenProb(price, feeRate);
}

export interface CarryCandidate {
  price: number;
  daysToResolution: number;
  /** calibrated probability that the side being bought wins */
  winProb: number;
  /** taker fee rate; 0 when the order rests as maker */
  feeRate?: number;
  /** resolution disputed or under review */
  disputed?: boolean;
  sports?: boolean;
}

export interface CarryScreen {
  ok: boolean;
  reasons: string[];
  yieldNet: number;
  yieldAnnual: number;
  breakEvenProb: number;
  margin: number;
}

export function screenCarry(c: CarryCandidate, limits: Partial<CarryLimits> = {}): CarryScreen {
  const lim = { ...DEFAULT_CARRY_LIMITS, ...limits };
  const fee = c.feeRate ?? 0;
  const reasons: string[] = [];
  const inputsOk = validPrice(c.price) && validFee(fee);
  const daysOk = Number.isFinite(c.daysToResolution) && c.daysToResolution > 0;
  const probOk = Number.isFinite(c.winProb) && c.winProb >= 0 && c.winProb <= 1;
  if (!validPrice(c.price)) reasons.push('invalid price');
  if (!validFee(fee)) reasons.push('invalid fee rate');
  if (!daysOk) reasons.push('invalid days to resolution');
  if (!probOk) reasons.push('invalid win probability');

  const yieldNet = inputsOk ? carryNetYield(c.price, fee) : 0;
  const yieldAnnual = inputsOk && daysOk ? carryAnnualYield(c.price, c.daysToResolution, fee) : 0;
  const breakEvenProb = carryBreakEvenProb(c.price, fee);
  const margin = inputsOk && probOk ? carryMargin(c.winProb, c.price, fee) : 0;

  if (validPrice(c.price) && (c.price < lim.minPrice || c.price > lim.maxPrice)) {
    reasons.push(`price ${c.price} outside [${lim.minPrice}, ${lim.maxPrice}]`);
  }
  if (daysOk && (c.daysToResolution < lim.minDays || c.daysToResolution > lim.maxDays)) {
    reasons.push(`${c.daysToResolution} days outside [${lim.minDays}, ${lim.maxDays}]`);
  }
  if (inputsOk && daysOk && yieldAnnual < lim.minYieldAnnual) {
    reasons.push(`annual yield ${yieldAnnual.toFixed(4)} < min ${lim.minYieldAnnual}`);
  }
  if (inputsOk && probOk && margin < lim.minMargin) {
    reasons.push(`margin ${margin.toFixed(4)} over break-even < required ${lim.minMargin}`);
  }
  if (c.disputed) reasons.push('resolution disputed or under review');
  if (c.sports && !lim.allowSports) reasons.push('sports markets not allowed');
  return { ok: reasons.length === 0, reasons, yieldNet, yieldAnnual, breakEvenProb, margin };
}

export interface CarrySizingInput {
  bankrollUsd: number;
  /** stakes of the carry positions already open */
  openStakesUsd?: number[];
  /** largest stake for one position, as a fraction of bankroll; default 0.01 */
  maxLossPct?: number;
  /** how many positions are assumed to resolve wrong together; default 2 */
  wrongResolutions?: number;
  /** bankroll fraction those simultaneous losses may cost; default 0.02 */
  drawdownBudgetPct?: number;
  /** cap on all carry stakes together, as a fraction of bankroll; default 1 */
  maxTotalPct?: number;
  cashUsd?: number;
}

export interface CarrySizing {
  stakeUsd: number;
  /** total carry stake the limits allow, open positions included */
  totalCapUsd: number;
  /** loss if the `wrongResolutions` largest positions, this one included, all fail */
  worstCaseLossUsd: number;
  reason: string;
}

const pct = (x: number | undefined, fallback: number) => (x === undefined ? fallback : x);

/**
 * Stake for one more carry position. The whole stake is the loss if it
 * resolves wrong, so it is capped per position, and the K largest stakes
 * (open ones plus this one) must fit the drawdown budget together.
 */
export function sizeCarry(input: CarrySizingInput): CarrySizing {
  const none = (reason: string, totalCapUsd = 0): CarrySizing => ({ stakeUsd: 0, totalCapUsd, worstCaseLossUsd: 0, reason });
  const bankroll = input.bankrollUsd;
  if (!(Number.isFinite(bankroll) && bankroll > 0)) return none('invalid bankroll');
  const maxLossPct = pct(input.maxLossPct, 0.01);
  const budgetPct = pct(input.drawdownBudgetPct, 0.02);
  const totalPct = pct(input.maxTotalPct, 1);
  const k = pct(input.wrongResolutions, 2);
  if (!(Number.isFinite(maxLossPct) && maxLossPct > 0 && maxLossPct <= 1)) return none('invalid maxLossPct');
  if (!(Number.isFinite(budgetPct) && budgetPct > 0 && budgetPct <= 1)) return none('invalid drawdownBudgetPct');
  if (!(Number.isFinite(totalPct) && totalPct > 0 && totalPct <= 1)) return none('invalid maxTotalPct');
  if (!(Number.isInteger(k) && k >= 1)) return none('invalid wrongResolutions');
  const open = input.openStakesUsd ?? [];
  if (open.some(s => !Number.isFinite(s) || s < 0)) return none('invalid open stakes');
  const cash = input.cashUsd ?? Infinity;
  if (Number.isNaN(cash)) return none('invalid cash');

  const sorted = [...open].sort((a, b) => b - a);
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  const budget = budgetPct * bankroll;
  const totalCapUsd = totalPct * bankroll;
  if (sum(sorted.slice(0, k)) > budget + 1e-9) return none('open positions already exceed the drawdown budget', totalCapUsd);
  const worstOthers = sum(sorted.slice(0, k - 1));

  const limits: [number, string][] = [
    [maxLossPct * bankroll, 'ok: per-position limit'],
    [budget - worstOthers, `ok: capped by ${k} simultaneous wrong resolutions`],
    [totalCapUsd - sum(open), 'ok: capped by total carry stake'],
    [cash, 'ok: capped by cash'],
  ];
  const [stake, reason] = limits.reduce((a, b) => (b[0] < a[0] ? b : a));
  if (!(stake > 1e-9)) {
    const why = reason.replace(/^ok: (capped by )?/, '');
    return none(`no room: ${why}`, totalCapUsd);
  }
  return { stakeUsd: stake, totalCapUsd, worstCaseLossUsd: worstOthers + stake, reason };
}
