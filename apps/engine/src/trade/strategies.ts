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
import { blendWithMarket, clampProb, type RiskLimits } from '@midas/core';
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
  reasons: string[];
}

export interface StrategyInput {
  market: Market;
  signal: Signal;
  risk: RiskLimits;
  mode: 'reflex' | 'signal';
  /** fresh YES mid and spread */
  mid: number;
  spread: number;
  /** when the news behind the signal was published */
  newsMs: number;
  nowMs: number;
}

export interface Strategy {
  id: string;
  /** undefined = this playbook has nothing to say about the signal */
  propose(input: StrategyInput): Candidate | undefined;
}

const reaction: Strategy = {
  id: 'reaction',
  propose({ market: m, signal, risk: r, mid, spread, newsMs, nowMs }) {
    if (Math.abs(signal.expectedDelta) < 0.015) return undefined;
    const reasons: string[] = [];
    const moved = mid - signal.probMarket;
    const remaining = signal.expectedDelta - moved;
    const dir = Math.sign(signal.expectedDelta);
    if (Math.sign(remaining) !== dir || Math.abs(remaining) < 0.5 * Math.abs(signal.expectedDelta)) {
      reasons.push(`already priced: ${(100 * moved).toFixed(1)} of ${(100 * signal.expectedDelta).toFixed(1)} pts moved`);
    }
    const elapsedMin = (nowMs - newsMs) / 60_000;
    if (elapsedMin > 4 * signal.halfLifeMin + 30) reasons.push(`stale: ${elapsedMin.toFixed(0)} min after news`);
    const target = clampProb(signal.probMarket + signal.expectedDelta, 0.01);
    const outcome: 'YES' | 'NO' = dir > 0 ? 'YES' : 'NO';
    const pOut = outcome === 'YES' ? target : 1 - target;
    const entry = outcome === 'YES' ? mid + spread / 2 : 1 - mid + spread / 2;
    // This trade is closed by selling, so it pays the taker fee twice, and
    // sizing only sees the entry. The minimum edge must survive the round trip.
    const roundTrip = pOut - entry - takerFee(m, 1, entry) - takerFee(m, 1, pOut);
    if (roundTrip < r.minEdge) {
      reasons.push(`round trip nets ${(100 * roundTrip).toFixed(1)} pts after entry and exit fees (< ${(100 * r.minEdge).toFixed(1)})`);
    }
    return {
      strategy: 'reaction',
      outcome,
      p: pOut,
      mid,
      edge: pOut - entry,
      postOnly: false,
      plan: {
        strategy: 'reaction',
        targetPrice: clampProb(entry + 0.8 * (pOut - entry), 0.01),
        stopPrice: Math.max(0.01, entry - 0.8 * Math.abs(signal.expectedDelta)),
        timeStopMs: nowMs + Math.max(10, 3 * signal.halfLifeMin) * 60_000,
      },
      reasons,
    };
  },
};

const value: Strategy = {
  id: 'value',
  propose({ market: m, signal, risk: r, mode, mid, spread }) {
    // never on a bare reflex
    if (mode === 'reflex' || !(signal.confidence > 0)) return undefined;
    const reasons: string[] = [];
    const fair = blendWithMarket(signal.probYes, mid, r.modelTrust);
    const outcome: 'YES' | 'NO' = fair > mid ? 'YES' : 'NO';
    const pOut = outcome === 'YES' ? fair : 1 - fair;
    const price = outcome === 'YES' ? mid : 1 - mid;
    if (mid < 0.15 || mid > 0.85) reasons.push(`price ${mid.toFixed(2)} outside 0.15–0.85`);
    if (price < 0.1) reasons.push('longshot under 10¢');
    const hrs = hoursToResolution(m);
    if (hrs !== undefined && hrs < 72) reasons.push(`resolves in ${hrs.toFixed(0)}h (<72h)`);
    // ensemble spread in probability space
    const spreadProb = signal.disagreement * mid * (1 - mid);
    const hurdle = r.minEdge + spread / 2 + takerFee(m, 1, price) + 1.5 * spreadProb;
    const gap = Math.abs(fair - mid);
    if (gap < hurdle) reasons.push(`gap ${(100 * gap).toFixed(1)} < hurdle ${(100 * hurdle).toFixed(1)} pts`);
    return {
      strategy: 'value',
      outcome,
      p: pOut,
      mid,
      edge: gap,
      postOnly: spread >= 2 * (m.tickSize || 0.01),
      plan: { strategy: 'value', targetPrice: clampProb(pOut, 0.01), stopPrice: 0, timeStopMs: 0 },
      reasons,
    };
  },
};

export const STRATEGIES: Strategy[] = [reaction, value];
