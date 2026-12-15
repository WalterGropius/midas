// Polymarket liquidity-reward estimator and quote planner.
//
// Each rewarded market pays a daily pool to makers resting orders within
// `maxSpread` of the midpoint. The book is sampled once a minute; an order
// scores ((v − s) / v)² × size, and a maker's sample score is Q_min: the
// smaller of its two sides, or a third of the larger one while the midpoint is
// in [0.10, 0.90] (docs.polymarket.com/programs/liquidity-rewards, read
// 2026-12-14). The pool is split pro rata to Q_min.
//
// This module only measures the income side. A replay of naive two-sided
// quoting earned about as much in rewards as it lost to adverse selection, so
// an estimate from here is never a reason to quote on its own: pair it with
// the realised markouts from makerfill.ts.
//
// Prices are in each token's own price space. There is no shorting, so our
// quotes are always BUYs; a NO bid at q is the same resting liquidity as a YES
// ask at 1 − q, which is how the competing (YES) book is compared with it.
import type { BookLevel } from './kelly';

/** Scaling factor c: "currently 3.0 on all markets". */
export const REWARD_SCALE = 3;
/** Single-sided liquidity scores only while the midpoint is inside this range. */
export const REWARD_SINGLE_SIDED_MIN = 0.1;
export const REWARD_SINGLE_SIDED_MAX = 0.9;
export const REWARD_SAMPLES_PER_DAY = 1440;
/** Daily amounts below this are not paid. */
export const REWARD_MIN_PAYOUT_USD = 1;

const EPS = 1e-9;

export interface RewardMarket {
  /** YES midpoint (the venue uses a size-cutoff-adjusted midpoint; pass the best estimate of it) */
  mid: number;
  /** max spread from the midpoint in price units: 3.5¢ → 0.035 (see rewardBand) */
  maxSpread: number;
  /** orders smaller than this many shares score 0 */
  minSize: number;
  /** c, default REWARD_SCALE */
  scale?: number;
  /** b, the in-game multiplier; default 1 */
  multiplier?: number;
}

export interface RewardQuote {
  token: 'YES' | 'NO';
  side: 'BUY' | 'SELL';
  /** price of `token` */
  price: number;
  size: number;
}

export interface SideScores {
  /** bids on YES plus asks on NO */
  qOne: number;
  /** asks on YES plus bids on NO */
  qTwo: number;
  qMin: number;
}

/** `rewardsMaxSpread` is published in cents. */
export function rewardBand(maxSpreadCents: number): number {
  return Number.isFinite(maxSpreadCents) && maxSpreadCents > 0 ? maxSpreadCents / 100 : 0;
}

/**
 * S(v, s) × size. An order on the far side of the midpoint (s < 0) scores 0
 * here: the docs do not say how it is treated, and 0 cannot overstate income.
 */
export function orderScore(maxSpread: number, spread: number, size: number, minSize = 0, multiplier = 1): number {
  if (!(maxSpread > 0) || !Number.isFinite(maxSpread) || !Number.isFinite(spread)) return 0;
  if (!(size > 0) || !Number.isFinite(size) || size + EPS < minSize) return 0;
  if (spread < -EPS || spread >= maxSpread - EPS) return 0;
  const b = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  const r = (maxSpread - Math.max(0, spread)) / maxSpread;
  return r * r * size * b;
}

export function singleSidedScores(mid: number): boolean {
  return mid >= REWARD_SINGLE_SIDED_MIN - EPS && mid <= REWARD_SINGLE_SIDED_MAX + EPS;
}

export function qMin(qOne: number, qTwo: number, mid: number, scale = REWARD_SCALE): number {
  const a = Number.isFinite(qOne) && qOne > 0 ? qOne : 0;
  const b = Number.isFinite(qTwo) && qTwo > 0 ? qTwo : 0;
  if (!Number.isFinite(mid)) return 0;
  const lo = Math.min(a, b);
  if (!singleSidedScores(mid)) return lo;
  const c = Number.isFinite(scale) && scale >= 1 ? scale : REWARD_SCALE;
  return Math.max(lo, Math.max(a, b) / c);
}

function validMarket(m: RewardMarket): boolean {
  return Number.isFinite(m.mid) && m.mid > 0 && m.mid < 1 && Number.isFinite(m.maxSpread) && m.maxSpread > 0;
}

/** Q_one, Q_two and Q_min of one maker's orders. */
export function quoteSetScore(quotes: RewardQuote[], market: RewardMarket): SideScores {
  if (!validMarket(market)) return { qOne: 0, qTwo: 0, qMin: 0 };
  let qOne = 0;
  let qTwo = 0;
  for (const q of quotes) {
    if (!Number.isFinite(q.price) || q.price <= 0 || q.price >= 1) continue;
    const mid = q.token === 'YES' ? market.mid : 1 - market.mid;
    const spread = q.side === 'BUY' ? mid - q.price : q.price - mid;
    const score = orderScore(market.maxSpread, spread, q.size, market.minSize, market.multiplier);
    if ((q.token === 'YES') === (q.side === 'BUY')) qOne += score;
    else qTwo += score;
  }
  return { qOne, qTwo, qMin: qMin(qOne, qTwo, market.mid, market.scale) };
}

export interface CompetingBook {
  /** YES bids and asks resting from everyone else (our own orders removed) */
  bids: BookLevel[];
  asks: BookLevel[];
}

export interface BookScores extends SideScores {
  /** bounds on Σ Q_min over the makers behind the levels, whose split we cannot see */
  qMinLow: number;
  qMinHigh: number;
}

/**
 * Score of the visible book inside the band. `qMin` treats it as one maker.
 * The true total depends on how the size is split between makers: it is
 * lowest when each of them is as one-sided as possible and highest when all
 * are balanced, which gives the two bounds.
 */
export function bookScore(book: CompetingBook, market: RewardMarket): BookScores {
  if (!validMarket(market)) return { qOne: 0, qTwo: 0, qMin: 0, qMinLow: 0, qMinHigh: 0 };
  const side = (levels: BookLevel[], sign: 1 | -1) =>
    levels.reduce(
      (sum, l) =>
        // a level smaller than the cutoff cannot contain an order that reaches it
        sum + orderScore(market.maxSpread, sign * (market.mid - l.price), l.size, market.minSize, market.multiplier),
      0
    );
  const qOne = side(book.bids, 1);
  const qTwo = side(book.asks, -1);
  const c = Number.isFinite(market.scale) && (market.scale as number) >= 1 ? (market.scale as number) : REWARD_SCALE;
  const inRange = singleSidedScores(market.mid);
  return {
    qOne,
    qTwo,
    qMin: qMin(qOne, qTwo, market.mid, c),
    qMinLow: inRange ? (qOne + qTwo) / (2 * c) : 0,
    qMinHigh: inRange ? (qOne + qTwo) * Math.max(0.5, 1 / c) : Math.min(qOne, qTwo),
  };
}

export interface RewardShare {
  ours: SideScores;
  competitors: BookScores;
  /** our Q_min / total Q_min with the competing book scored as one maker */
  share: number;
  shareLow: number;
  shareHigh: number;
}

function ratio(ours: number, theirs: number): number {
  if (!(ours > 0)) return 0;
  return ours / (ours + Math.max(0, theirs));
}

export function estimateRewardShare(quotes: RewardQuote[], book: CompetingBook, market: RewardMarket): RewardShare {
  const ours = quoteSetScore(quotes, market);
  const competitors = bookScore(book, market);
  return {
    ours,
    competitors,
    share: ratio(ours.qMin, competitors.qMin),
    shareLow: ratio(ours.qMin, competitors.qMinHigh),
    shareHigh: ratio(ours.qMin, competitors.qMinLow),
  };
}

export interface RewardEstimate extends RewardShare {
  perMinuteUsd: number;
  perDayUsd: number;
  perDayLowUsd: number;
  perDayHighUsd: number;
  /** the day's amount would fall under the venue's minimum payout */
  belowMinPayout: boolean;
}

/**
 * Expected reward if the book stays as it is. `uptime` is the fraction of the
 * day's samples our quotes are resting for.
 */
export function estimateReward(
  quotes: RewardQuote[],
  book: CompetingBook,
  market: RewardMarket & { dailyPoolUsd: number },
  uptime = 1
): RewardEstimate {
  const s = estimateRewardShare(quotes, book, market);
  const pool = Number.isFinite(market.dailyPoolUsd) && market.dailyPoolUsd > 0 ? market.dailyPoolUsd : 0;
  const up = Number.isFinite(uptime) ? Math.min(1, Math.max(0, uptime)) : 0;
  const perDayUsd = s.share * pool * up;
  return {
    ...s,
    perMinuteUsd: (s.share * pool) / REWARD_SAMPLES_PER_DAY,
    perDayUsd,
    perDayLowUsd: s.shareLow * pool * up,
    perDayHighUsd: s.shareHigh * pool * up,
    belowMinPayout: perDayUsd < REWARD_MIN_PAYOUT_USD,
  };
}

export interface QuotePlanInput {
  /** YES midpoint */
  mid: number;
  tick: number;
  /** reward band in price units */
  maxSpread: number;
  /** reward min size in shares */
  minSize: number;
  /** cash each bid may commit */
  budgetPerSideUsd: number;
  yesShares: number;
  noShares: number;
  /** largest net position, |YES − NO| shares, the plan may grow into */
  inventoryCapShares: number;
  /** distance from the midpoint as a fraction of the band; default 0.5 */
  distanceFrac?: number;
  /** extra distance on the side that adds to the net position, as a fraction of d at the cap; default 0.5 */
  inventorySkew?: number;
  /** YES book top, to stay post-only */
  bestBid?: number;
  bestAsk?: number;
  /** share-size increment; default 0.01 */
  sizeStep?: number;
  scale?: number;
}

export interface PlannedQuote {
  token: 'YES' | 'NO';
  side: 'BUY';
  price: number;
  size: number;
  costUsd: number;
  /** distance from that token's midpoint */
  spread: number;
}

export interface QuotePlan {
  yes: PlannedQuote | null;
  no: PlannedQuote | null;
  /** Q_min of the returned quotes */
  qMin: number;
  /** why a side, or the whole plan, was declined */
  reasons: string[];
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/**
 * The two resting bids for one market: YES at mid − d and NO at (1 − mid) − d.
 * A YES + NO pair redeems for $1, so only the net position is inventory. The
 * side that would grow it is pushed away from the midpoint, sized into the
 * room left under the cap, and dropped once the cap is reached.
 */
export function planRewardQuotes(input: QuotePlanInput): QuotePlan {
  const reasons: string[] = [];
  const none = (reason: string): QuotePlan => ({ yes: null, no: null, qMin: 0, reasons: [...reasons, reason] });
  const { mid, tick, maxSpread, minSize } = input;
  if (!(Number.isFinite(mid) && mid > 0 && mid < 1)) return none('invalid midpoint');
  if (!(Number.isFinite(tick) && tick > 0 && tick < 1)) return none('invalid tick');
  if (!(Number.isFinite(maxSpread) && maxSpread > 0)) return none('invalid reward band');
  if (!(Number.isFinite(minSize) && minSize >= 0)) return none('invalid min size');
  const budget = input.budgetPerSideUsd;
  if (!(Number.isFinite(budget) && budget > 0)) return none('no budget');
  const cap = input.inventoryCapShares;
  if (!(Number.isFinite(cap) && cap > 0)) return none('no inventory cap');
  const yesHeld = Number.isFinite(input.yesShares) ? Math.max(0, input.yesShares) : NaN;
  const noHeld = Number.isFinite(input.noShares) ? Math.max(0, input.noShares) : NaN;
  if (Number.isNaN(yesHeld) || Number.isNaN(noHeld)) return none('invalid inventory');

  const frac = Number.isFinite(input.distanceFrac) ? Math.min(1, Math.max(0, input.distanceFrac as number)) : 0.5;
  const skew = Number.isFinite(input.inventorySkew) ? Math.max(0, input.inventorySkew as number) : 0.5;
  const step = Number.isFinite(input.sizeStep) && (input.sizeStep as number) > 0 ? (input.sizeStep as number) : 0.01;
  const net = yesHeld - noHeld;
  const market: RewardMarket = { mid, maxSpread, minSize, scale: input.scale };

  const plan = (token: 'YES' | 'NO'): PlannedQuote | null => {
    const tokenMid = token === 'YES' ? mid : 1 - mid;
    // net position in this token's direction: positive means this bid adds to it
    const held = token === 'YES' ? net : -net;
    if (held >= cap - EPS) {
      reasons.push(`${token}: inventory at cap`);
      return null;
    }
    const d = frac * maxSpread * (1 + skew * Math.max(0, held / cap));
    let ticks = Math.floor((tokenMid - d) / tick + 1e-6);
    // never bid at the midpoint itself: that is the fill most exposed to being picked off
    if (tokenMid - ticks * tick < EPS) ticks--;
    // rounding down may leave the band; the tick above is the closest that can still score
    if (tokenMid - ticks * tick >= maxSpread - EPS && tokenMid - (ticks + 1) * tick >= EPS) ticks++;
    // post-only: stay a tick under this token's best ask
    const bestAsk = token === 'YES' ? input.bestAsk : input.bestBid === undefined ? undefined : 1 - input.bestBid;
    let crossed = false;
    if (bestAsk !== undefined && Number.isFinite(bestAsk)) {
      const maxTicks = Math.ceil(bestAsk / tick - 1e-6) - 1;
      if (ticks > maxTicks) {
        ticks = maxTicks;
        crossed = true;
      }
    }
    const price = round6(ticks * tick);
    const spread = round6(tokenMid - price);
    if (!(price >= tick - EPS && price <= 1 - tick + EPS)) {
      reasons.push(`${token}: no valid price`);
      return null;
    }
    if (spread < EPS || spread >= maxSpread - EPS) {
      reasons.push(crossed ? `${token}: would cross the book inside the band` : `${token}: band too tight for tick`);
      return null;
    }
    const wanted = Math.min(budget / price, cap - held);
    const size = round6(Math.floor(wanted / step + 1e-6) * step);
    if (!(size > 0) || size + EPS < minSize) {
      reasons.push(
        budget / price + EPS < minSize
          ? `${token}: budget buys ${(budget / price).toFixed(2)} shares, below min size ${minSize}`
          : `${token}: room under the inventory cap is below min size ${minSize}`
      );
      return null;
    }
    return { token, side: 'BUY', price, size, costUsd: round6(size * price), spread };
  };

  const yes = plan('YES');
  const no = plan('NO');
  if (!yes && !no) return { yes: null, no: null, qMin: 0, reasons };
  if ((!yes || !no) && !singleSidedScores(mid)) {
    return none('mid outside [0.10, 0.90] and only one side quotable: single-sided liquidity scores 0');
  }
  const quotes = [yes, no].filter((q): q is PlannedQuote => q !== null);
  return { yes, no, qMin: quoteSetScore(quotes, market).qMin, reasons };
}
