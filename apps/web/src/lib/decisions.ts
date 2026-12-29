// The decision list of a session: one entry per signal, however often it was
// looked at. A recheck is a second look at the same trade, not another trade.
import { decisionCases } from '@midas/core';
import type { Decision } from '@midas/stdb-bindings/types';

/** The four statuses, plus 'rejected' for refusals from before statuses were recorded. */
export const DECISION_STATES = ['approved', 'skip', 'wait', 'blocked', 'rejected'] as const;
export type DecisionState = (typeof DECISION_STATES)[number];

export function decisionState(d: Pick<Decision, 'status' | 'verdict'>): DecisionState {
  const known = DECISION_STATES.find(s => s === d.status);
  return known ?? (d.verdict === 'approved' ? 'approved' : 'rejected');
}

export interface DecisionCase {
  /** first look first; never empty */
  attempts: Decision[];
  last: Decision;
  /** what came of it: the state of the last look */
  state: DecisionState;
}

/** Latest activity first. */
export function decisionList(decisions: readonly Decision[]): DecisionCase[] {
  return decisionCases(decisions)
    .map(attempts => {
      const last = attempts[attempts.length - 1];
      return { attempts, last, state: decisionState(last) };
    })
    .sort((a, b) => Number(b.last.createdAt.microsSinceUnixEpoch - a.last.createdAt.microsSinceUnixEpoch));
}

export interface ReasonLine {
  /** absent on notes, and on rows from before the codes */
  code?: string;
  text: string;
}

/** `codes` belong to the first reasons, in order; what follows them are notes. */
export function reasonLines(d: Pick<Decision, 'reasons' | 'codes'>): ReasonLine[] {
  return d.reasons.map((text, i) => ({ code: d.codes[i], text }));
}
