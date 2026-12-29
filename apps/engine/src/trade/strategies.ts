// Strategies turn one signal into trade candidates. Each is a pure function of
// the signal, a fresh quote and the session's limits, so a new playbook — or a
// new kind of market — is one more entry in STRATEGIES. The gates, sizing and
// execution in decide.ts are shared by all of them and cannot be skipped.
//
//   reaction — trade the predicted move caused by the news, exit on target,
//              stop or time; skip if ≥50% of the move already happened
//              (RSS is late; the market may already know).
//   value    — trade the gap between the market-blended fair value and the
//              price, only for mid-range prices and ≥3 days to resolution,
//              post-only (maker, fee-free) and held toward resolution.
//
// Structural arbitrage needs no signal and trades whole events, so it lives
// in trade/basket.ts rather than here.
import { blendWithMarket, clampProb, reason, type Reason, type RiskLimits } from '@midas/core';
import type { Market, Signal } from '@midas/stdb-bindings/types';
import { hoursToResolution } from '../intel/common';
import { takerFee, type ExitPlan } from './executor';

export interface Candidate {
  strategy: string;
  outcome: 'YES' | 'NO';
  /** probability (outcome space) used for sizing */
  p: number;
  /** current market mid (YES space) */
  mid: number;
  edge: number;
  postOnly: boolean;
  plan: ExitPlan;
  /** blockers: a candidate with any reason is recorded but never traded */
  reasons: Reason[];
}

export interface StrategyInput {
  market: Market;
  signal: Signal;
  risk: RiskLimits;
  mode: 'reflex' | 'signal';
  /** weight of the model against the price fitted for this kind of market; it can only lower risk.modelTrust */
  fittedTrust?: number;
  /** fresh YES mid and spread */
  mid: number;
  spread: number;
  /** when the news behind the signal was published */
  newsMs: number;
  /** YES mid well before publication (median of the hour before), when bars exist: RSS is late, so the move often precedes the article */
  preNewsMids?: (number | undefined)[];
  /** start of the next scheduled event that decides this market, when one is known */
  nextCatalystMs?: number;
  nowMs: number;
}

/** Minutes after the news at which a reaction trade is too late. */
export function staleAfterMin(halfLifeMin: number): number {
  return Math.min(4 * halfLifeMin + 30, Math.max(15, 2 * halfLifeMin));
}

export interface Strategy {
  id: string;
  /** undefined = this playbook has nothing to say about the signal */
  propose(input: StrategyInput): Candidate | undefined;
}

const reaction: Strategy = {
  id: 'reaction',
  propose({ market: m, signal, risk: r, mid, spread, newsMs, preNewsMids = [], nextCatalystMs, nowMs }) {
    if (Math.abs(signal.expectedDelta) < 0.015) return undefined;
    const reasons: Reason[] = [];
    const dir = Math.sign(signal.expectedDelta);
    const size = Math.abs(signal.expectedDelta);
    // Move already made in the predicted direction, measured from the signal's
    // reference price and from before the article: whichever is larger counts.
    const moved = Math.max(dir * (mid - signal.probMarket), ...preNewsMids.map(p => (p === undefined ? -Infinity : dir * (mid - p))));
    if (moved >= 0.5 * size) reasons.push(reason('already_priced', `already priced: ${(100 * moved).toFixed(1)} of ${(100 * size).toFixed(1)} pts moved`));
    const elapsedMin = (nowMs - newsMs) / 60_000;
    const staleAfter = staleAfterMin(signal.halfLifeMin);
    if (elapsedMin > staleAfter) reasons.push(reason('news_stale', `stale: ${elapsedMin.toFixed(0)} min after news (limit ${staleAfter.toFixed(0)})`));
    const timeStopMs = nowMs + Math.max(10, 3 * signal.halfLifeMin) * 60_000;
    if (nextCatalystMs !== undefined && nowMs < nextCatalystMs && nextCatalystMs < timeStopMs) {
      reasons.push(reason('catalyst_in_window', `a scheduled event starts in ${((nextCatalystMs - nowMs) / 60_000).toFixed(0)} min, before the time stop (${((timeStopMs - nowMs) / 60_000).toFixed(0)} min)`));
    }
    if (spread > 0.3 * size) reasons.push(reason('spread_vs_move', `spread ${(100 * spread).toFixed(1)} pts is more than 30% of the predicted move`));
    const target = clampProb(signal.probMarket + signal.expectedDelta, 0.01);
    const outcome: 'YES' | 'NO' = dir > 0 ? 'YES' : 'NO';
    const pOut = outcome === 'YES' ? target : 1 - target;
    const entry = outcome === 'YES' ? mid + spread / 2 : 1 - mid + spread / 2;
    // Exits are tested on the bid, so the plan is written in bid terms: if the
    // forecast is right the bid ends half a spread under the target mid, and
    // the planned sale is 80% of the way there. The trade is closed by
    // selling, so it pays the taker fee twice; the gate uses that planned
    // exit, not the target mid.
    const exitBid = pOut - spread / 2;
    const targetPrice = clampProb(entry + 0.8 * (exitBid - entry), 0.01);
    const win = targetPrice - entry - takerFee(m, 1, entry) - takerFee(m, 1, targetPrice);
    if (win < r.minEdge) {
      reasons.push(reason('exit_edge_thin', `planned exit nets ${(100 * win).toFixed(1)} pts after entry and exit fees (< ${(100 * r.minEdge).toFixed(1)})`));
    }
    // The bid starts one spread under the entry; the stop sits half the
    // predicted move below that, so the first mark cannot trigger it.
    const stopPrice = Math.max(0.01, entry - spread - 0.5 * size);
    return {
      strategy: 'reaction',
      outcome,
      p: pOut,
      mid,
      edge: pOut - entry,
      postOnly: false,
      plan: {
        strategy: 'reaction',
        targetPrice,
        stopPrice,
        timeStopMs,
      },
      reasons,
    };
  },
};

const value: Strategy = {
  id: 'value',
  propose({ market: m, signal, risk: r, mode, mid, spread, fittedTrust }) {
    // never on a bare reflex
    if (mode === 'reflex' || !(signal.confidence > 0)) return undefined;
    const reasons: Reason[] = [];
    const fair = blendWithMarket(signal.probYes, mid, Math.min(r.modelTrust, fittedTrust ?? r.modelTrust));
    const outcome: 'YES' | 'NO' = fair > mid ? 'YES' : 'NO';
    const pOut = outcome === 'YES' ? fair : 1 - fair;
    const price = outcome === 'YES' ? mid : 1 - mid;
    if (mid < 0.15 || mid > 0.85) reasons.push(reason('price_band', `price ${mid.toFixed(2)} outside 0.15–0.85`));
    if (price < 0.1) reasons.push(reason('longshot', 'longshot under 10¢'));
    const hrs = hoursToResolution(m);
    if (hrs !== undefined && hrs < 72) reasons.push(reason('near_resolution', `resolves in ${hrs.toFixed(0)}h (<72h)`));
    // ensemble spread in probability space
    const spreadProb = signal.disagreement * mid * (1 - mid);
    const hurdle = r.minEdge + spread / 2 + takerFee(m, 1, price) + 1.5 * spreadProb;
    const gap = Math.abs(fair - mid);
    if (gap < hurdle) reasons.push(reason('below_hurdle', `gap ${(100 * gap).toFixed(1)} < hurdle ${(100 * hurdle).toFixed(1)} pts`));
    return {
      strategy: 'value',
      outcome,
      p: pOut,
      mid,
      edge: gap,
      // 1e-9: a two-tick spread computed from floats can land a hair under 2 ticks
      postOnly: spread >= 2 * (m.tickSize || 0.01) - 1e-9,
      plan: { strategy: 'value', targetPrice: clampProb(pOut, 0.01), stopPrice: 0, timeStopMs: 0 },
      reasons,
    };
  },
};

export const STRATEGIES: Strategy[] = [reaction, value];
