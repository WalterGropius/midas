// When a decision that was not final is made again. A wait (a wide spread, a
// thin book) may pass in a minute and a blocked one needs its data back; a
// skip or an approval is final. The limits keep one signal from being retried
// until it happens to pass.
import type { DecisionStatus } from './reasons';

export interface RecheckInput {
  status: DecisionStatus;
  /** the attempt just made; 0 = the first decision */
  attempt: number;
  nowMs: number;
  /** after this the signal is too old to act on */
  deadlineMs: number;
  maxWait: number;
  maxBlocked: number;
  delayMs: number;
}

/** Time of the next attempt, or undefined when this decision ends the chain. */
export function nextRecheck({ status, attempt, nowMs, deadlineMs, maxWait, maxBlocked, delayMs }: RecheckInput): number | undefined {
  const max = status === 'wait' ? maxWait : status === 'blocked' ? maxBlocked : 0;
  if (!(attempt < max)) return undefined;
  const at = nowMs + delayMs;
  return at <= deadlineMs ? at : undefined;
}
