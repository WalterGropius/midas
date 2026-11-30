// Structural arbitrage on a set of mutually exclusive outcomes.
//
// At most one outcome of such a set resolves YES, so one NO share of each of
// k outcomes pays at least k − 1. If the set is also exhaustive exactly one
// resolves YES, so one YES share of each pays exactly 1. When the asks (plus
// taker fees) sum to less than that payout, buying the whole basket locks in
// the difference whatever happens. No forecast is involved, which is why this
// is the best-evidenced edge in prediction markets (docs/RESEARCH.md).
//
// The planner walks every leg's book at once. The marginal cost of the next
// complete set only rises with size, so it buys sets until the marginal one no
// longer clears the hurdle: a floor per set plus the time value of the capital
// locked until resolution.
import { NO_FEES, type BookLevel, type FeeFn } from './kelly';

/** 'yes' buys YES on every outcome (needs an exhaustive set); 'no' buys NO on every outcome. */
export type BasketKind = 'yes' | 'no';

export interface BasketLeg {
  id: string;
  /** asks for the token this basket buys on the leg: YES asks for 'yes', NO asks for 'no' */
  asks: BookLevel[];
  /** taker fee; must be linear in shares (both fee models in kelly.ts are) */
  fee?: FeeFn;
  /** venue minimum order size in shares */
  minShares?: number;
}

export interface BasketInput {
  kind: BasketKind;
  legs: BasketLeg[];
  /** cash available for the whole basket, fees included */
  budgetUsd: number;
  /** cap on the number of complete sets (risk limits already applied) */
  maxSets?: number;
  /** minimum locked profit per set, in dollars */
  minProfitPerSet: number;
  /** required simple return on cost over the holding period (annual rate × years to resolution) */
  hurdleReturn: number;
  /** share-size increment the venue accepts */
  sizeStep?: number;
}

export interface BasketLegFill {
  id: string;
  shares: number;
  /** fees included */
  costUsd: number;
  feeUsd: number;
  avgPrice: number;
  /** worst price paid: the limit to send */
  limitPrice: number;
}

export interface BasketPlan {
  kind: BasketKind;
  /** complete sets bought (shares per leg) */
  sets: number;
  /** guaranteed payout per set while the structure holds */
  payoutPerSet: number;
  /** fees included */
  costUsd: number;
  feeUsd: number;
  profitUsd: number;
  /** profit / cost */
  roi: number;
  /** cost of the first set at the top of every book, fees included */
  topCostPerSet: number;
  /** loss if the structural assumption turns out false (see basketBreakLoss) */
  breakLossUsd: number;
  legs: BasketLegFill[];
  reason: string;
}

/** Worst-case payout of one complete set over `legs` outcomes. */
export function basketPayout(kind: BasketKind, legs: number): number {
  return kind === 'yes' ? 1 : Math.max(0, legs - 1);
}

/**
 * What the basket loses if the structure it relies on is wrong. A 'yes' basket
 * assumes the listed outcomes are exhaustive: if something else wins, every
 * leg expires worthless. A 'no' basket assumes exclusivity: if two outcomes
 * both resolve YES it is one dollar per set short.
 */
export function basketBreakLoss(kind: BasketKind, sets: number, costUsd: number, profitUsd: number): number {
  return kind === 'yes' ? costUsd : Math.max(0, sets - profitUsd);
}

function validAsks(asks: BookLevel[]): BookLevel[] {
  return asks.filter(l => l.size > 0 && l.price > 0 && l.price < 1).sort((a, b) => a.price - b.price);
}

export function planBasket(input: BasketInput): BasketPlan {
  const { kind, legs } = input;
  const payout = basketPayout(kind, legs.length);
  const none = (reason: string, topCostPerSet = 0): BasketPlan => ({
    kind,
    sets: 0,
    payoutPerSet: payout,
    costUsd: 0,
    feeUsd: 0,
    profitUsd: 0,
    roi: 0,
    topCostPerSet,
    breakLossUsd: 0,
    legs: [],
    reason,
  });
  if (legs.length < 2) return none('needs at least two outcomes');
  const books = legs.map(l => validAsks(l.asks));
  if (books.some(b => b.length === 0)) return none('a leg has no asks');
  const fees = legs.map(l => l.fee ?? NO_FEES);
  const perShare = (i: number, price: number) => price + fees[i](1, price);
  const top = books.reduce((sum, b, i) => sum + perShare(i, b[0].price), 0);
  // A set is worth buying while it still pays the floor on top of the hurdle.
  const clears = (cost: number) => cost * (1 + Math.max(0, input.hurdleReturn)) + input.minProfitPerSet <= payout + 1e-12;
  if (!clears(top)) return none(`a set costs ${top.toFixed(4)} against a payout of ${payout}`, top);

  const level = books.map(() => 0);
  const left = books.map(b => b[0].size);
  const maxSets = input.maxSets ?? Infinity;
  let budget = input.budgetUsd;
  let sets = 0;
  for (;;) {
    let cost = 0;
    for (let i = 0; i < books.length; i++) cost += perShare(i, books[i][level[i]].price);
    if (!clears(cost)) break;
    const take = Math.min(...left, maxSets - sets, budget / cost);
    if (!(take > 1e-9)) break;
    sets += take;
    budget -= take * cost;
    let dry = false;
    for (let i = 0; i < books.length; i++) {
      left[i] -= take;
      if (left[i] > 1e-9) continue;
      level[i]++;
      if (level[i] >= books[i].length) dry = true;
      else left[i] = books[i][level[i]].size;
    }
    if (dry) break;
  }

  const step = input.sizeStep ?? 0.01;
  sets = Number((Math.floor(sets / step + 1e-6) * step).toFixed(6));
  if (sets <= 0) return none('no size clears the hurdle within the limits', top);
  const minShares = Math.max(0, ...legs.map(l => l.minShares ?? 0));
  if (sets < minShares) return none(`below venue minimum ${minShares} shares`, top);

  // Exact fills for the rounded size.
  const fills: BasketLegFill[] = legs.map((leg, i) => {
    let remaining = sets;
    let notional = 0;
    let fee = 0;
    let worst = 0;
    for (const l of books[i]) {
      if (remaining <= 1e-9) break;
      const take = Math.min(l.size, remaining);
      notional += take * l.price;
      fee += fees[i](take, l.price);
      remaining -= take;
      worst = l.price;
    }
    return { id: leg.id, shares: sets, costUsd: notional + fee, feeUsd: fee, avgPrice: notional / sets, limitPrice: worst };
  });
  const costUsd = fills.reduce((s, f) => s + f.costUsd, 0);
  const feeUsd = fills.reduce((s, f) => s + f.feeUsd, 0);
  const profitUsd = sets * payout - costUsd;
  if (!(profitUsd > 0)) return none('no profit after fees', top);
  return {
    kind,
    sets,
    payoutPerSet: payout,
    costUsd,
    feeUsd,
    profitUsd,
    roi: profitUsd / costUsd,
    topCostPerSet: top,
    breakLossUsd: basketBreakLoss(kind, sets, costUsd, profitUsd),
    legs: fills,
    reason: 'ok',
  };
}

/**
 * Cheap screen from quotes alone, before any book is fetched: which baskets
 * could clear? `slack` allows for quotes that are a little stale.
 */
export function screenBaskets(quotes: { bid: number; ask: number }[], slack = 0.01): { yes: boolean; no: boolean; sumAsk: number; sumBid: number } {
  let sumAsk = 0;
  let sumBid = 0;
  for (const q of quotes) {
    // a missing quote can never be part of an arbitrage
    sumAsk += Number.isFinite(q.ask) && q.ask > 0 ? q.ask : 1;
    sumBid += Number.isFinite(q.bid) && q.bid > 0 ? q.bid : 0;
  }
  const enough = quotes.length >= 2;
  // buying every NO costs Σ(1 − bid) for a payout of n − 1: profitable when the bids sum past 1
  return { yes: enough && sumAsk < 1 + slack, no: enough && sumBid > 1 - slack, sumAsk, sumBid };
}

/** Simple annualized return of locking `roi` for `days`. */
export function annualizedReturn(roi: number, days: number): number {
  return (roi * 365) / Math.max(1, days);
}
