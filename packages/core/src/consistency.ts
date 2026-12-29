// Which prices of one venue contradict each other, whatever happens?
//
// Two structures give an answer without a forecast. Mutually exclusive
// outcomes: every YES together pays 1, every NO together pays n − 1 (arb.ts).
// Ladders: questions that differ only by a number or a deadline and are nested
// by logic. "Above 100k" contains "above 110k" and "by June" contains "by
// March", so YES on the wide question plus NO on the narrow one pays at least 1.
//
// The direction of a ladder is read from the wording, which is good enough to
// count and never good enough to trade: real money needs a venue adapter that
// vouches for the structure. This module only feeds a measurement of how often
// such contradictions open and for how long.
import { planBasket, type BasketPlan } from './arb';
import type { BookLevel, FeeFn } from './kelly';

const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';
const DATE = new RegExp(`\\b(?:${MONTHS})\\s+\\d{1,2}(?:,?\\s*\\d{4})?\\b`, 'gi');
const TIME = /\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b/gi;
const NUMBER = /\$?\d[\d,]*(?:\.\d+)?\s?(?:k|m|b|bn|t|%|°[cf])?(?![\w])/gi;

export interface LadderKey {
  kind: 'date' | 'number';
  /** the question with its rung cut out: rungs of one ladder share it */
  template: string;
  /** the threshold of a number ladder; a date ladder is ordered by the market's own end date */
  x?: number;
  /** +1: a larger rung is the narrower question; −1: a smaller rung is */
  narrows: 1 | -1;
}

function parseNumber(text: string): number {
  const raw = text.toLowerCase().replace(/[$,\s]/g, '');
  const scale = /k$/.test(raw) ? 1e3 : /m$/.test(raw) ? 1e6 : /bn?$/.test(raw) ? 1e9 : /t$/.test(raw) ? 1e12 : 1;
  return parseFloat(raw) * scale;
}

function direction(template: string, kind: LadderKey['kind']): 1 | -1 | 0 {
  if (kind === 'date') return /\b(by|before|on or before)\s+(the end of\s+)?<d>/.test(template) ? -1 : /\b(after|not before)\s+<d>/.test(template) ? 1 : 0;
  if (/\b(between|exactly|range|from)\b|<n>\s*(-|–|to)\s/.test(template)) return 0;
  // "no more than", "not exceed", "fail to reach": the word then means its opposite
  if (/\b(no|not|never|fails? to|won't|without)\b/.test(template)) return 0;
  // A bare "hit 45%" can mean rising to it or falling to it (one event asked
  // both about an approval rating, 2026-12-29), so on its own it says nothing.
  const up = /\(high\)|\b(above|over|exceeds?|greater than|more than|at least|reach(es)?|higher than|or more|or higher)\b|<n>\+|>\s?<n>|≥|↑/.test(template);
  const down = /\(low\)|\b(below|under|less than|fewer than|at most|dips? to|drops? to|falls? to|lower than|or less|or lower|or fewer)\b|<\s?<n>|≤|↓/.test(template);
  return up && !down ? 1 : down && !up ? -1 : 0;
}

/**
 * The ladders a question could be a rung of: one that varies its date, one that
 * varies its number. A question with two numbers, or whose wording does not say
 * which way it nests, belongs to none.
 */
export function ladderKeys(question: string): LadderKey[] {
  const out: LadderKey[] = [];
  const add = (kind: LadderKey['kind'], template: string, x?: number) => {
    const t = template.toLowerCase().replace(/\s+/g, ' ').trim();
    const narrows = direction(t, kind);
    if (narrows) out.push({ kind, template: t, x, narrows });
  };
  const dates = question.match(DATE) ?? [];
  if (dates.length === 1) add('date', question.replace(DATE, '<D>'));
  // digits of dates and times are not thresholds; same-length masks keep the positions
  const masked = question.replace(DATE, s => '_'.repeat(s.length)).replace(TIME, s => '_'.repeat(s.length));
  const numbers = [...masked.matchAll(NUMBER)];
  if (numbers.length === 1) {
    const [hit] = numbers;
    const x = parseNumber(hit[0]);
    if (Number.isFinite(x)) add('number', `${question.slice(0, hit.index)}<N>${question.slice(hit.index + hit[0].length)}`, x);
  }
  return out;
}

export interface Rung<M> {
  market: M;
  question: string;
  endMs: number;
}

/** YES on `wide` plus NO on `narrow` pays at least 1. */
export interface NestedPair<M> {
  wide: M;
  narrow: M;
}

export interface Ladder<M> {
  template: string;
  kind: LadderKey['kind'];
  rungs: number;
  pairs: NestedPair<M>[];
}

/** Every ladder among the markets of ONE event, with all nested pairs. */
export function findLadders<M>(markets: Rung<M>[]): Ladder<M>[] {
  const groups = new Map<string, { key: LadderKey; rungs: { market: M; x: number }[] }>();
  for (const m of markets) {
    if (!Number.isFinite(m.endMs)) continue;
    for (const key of ladderKeys(m.question)) {
      // A deadline in a title carries no year ("by February 28" may be next
      // year), so a date ladder is ordered by when its markets end. Two
      // thresholds are nested only if they are read at the same moment.
      const x = key.kind === 'date' ? m.endMs : key.x!;
      const id = key.kind === 'date' ? `d|${key.template}` : `n|${m.endMs}|${key.template}`;
      const g = groups.get(id) ?? { key, rungs: [] };
      g.rungs.push({ market: m.market, x });
      groups.set(id, g);
    }
  }
  const out: Ladder<M>[] = [];
  for (const { key, rungs } of groups.values()) {
    rungs.sort((a, b) => a.x - b.x);
    const pairs: NestedPair<M>[] = [];
    for (let i = 0; i < rungs.length; i++) {
      for (let j = i + 1; j < rungs.length; j++) {
        if (rungs[i].x === rungs[j].x) continue;
        pairs.push(key.narrows > 0 ? { wide: rungs[i].market, narrow: rungs[j].market } : { wide: rungs[j].market, narrow: rungs[i].market });
      }
    }
    if (pairs.length > 0) out.push({ template: key.template, kind: key.kind, rungs: rungs.length, pairs });
  }
  return out;
}

export interface PricedLeg {
  id: string;
  /** offers of the token this leg buys, any order */
  asks: BookLevel[];
  fee: FeeFn;
  minShares: number;
}

/** What buying `legs` for a sure payout of `kind` yields down to the last profitable share, with no account limits. */
export function profitAtDepth(kind: 'yes' | 'no', legs: PricedLeg[]): BasketPlan {
  return planBasket({ kind, legs, budgetUsd: Infinity, minProfitPerSet: 0, hurdleReturn: 0 });
}

/**
 * The profit one ladder holds. Rungs share their books with every other pair
 * they are part of, so the best pairs are taken first and each market is used
 * once: summing over all pairs would sell the same offer many times.
 */
export function takeDisjoint<P extends { wide: string; narrow: string; profitUsd: number }>(pairs: P[]): P[] {
  const used = new Set<string>();
  const out: P[] = [];
  for (const p of [...pairs].sort((a, b) => b.profitUsd - a.profitUsd)) {
    if (!(p.profitUsd > 0) || used.has(p.wide) || used.has(p.narrow)) continue;
    used.add(p.wide).add(p.narrow);
    out.push(p);
  }
  return out;
}
