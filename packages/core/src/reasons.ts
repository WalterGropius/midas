// Why a trade was refused, as codes. The text is for people; the code lets a
// machine tell three very different refusals apart: a rule that says never
// (hard), a fact that was missing (data) and a condition that may pass in a
// minute (transient). Without that, an outage reads like a judgment, a wide
// spread like a bad idea, and no gate can be scored on what it refused.
export type ReasonClass = 'hard' | 'data' | 'transient';

export const REASON_CLASS = {
  halt: 'hard',
  session_not_running: 'hard',
  market_inactive: 'hard',
  stale_price: 'data',
  stale_book: 'data',
  spread_wide: 'transient',
  max_positions: 'transient',
  strategy_budget: 'transient',
  circuit_breaker: 'hard',
  no_book: 'data',
  market_missing: 'data',
  one_sided_book: 'transient',
  no_strategy: 'hard',
  already_priced: 'hard',
  news_stale: 'hard',
  spread_vs_move: 'transient',
  exit_edge_thin: 'transient',
  price_band: 'hard',
  longshot: 'hard',
  near_resolution: 'hard',
  below_hurdle: 'transient',
  // a recheck whose forecast is no longer the newest on its market
  superseded: 'hard',
  noise_band: 'hard',
  opposite_side: 'hard',
  resting_order: 'transient',
  basket_leg: 'hard',
  basket_live: 'hard',
  execution_off: 'hard',
  live_gate: 'hard',
  cluster_cap: 'transient',
  forecaster_split: 'hard',
  few_confirmations: 'hard',
  no_outside_confirmation: 'hard',
  primary_contradicted: 'hard',
  not_tradeable: 'hard',
  catalyst_in_window: 'hard',
  injection_suspected: 'hard',
  // a live trade on one headline alone, while the reflex path has no record of its own
  reflex_unproven: 'hard',
  sizing: 'transient',
} as const satisfies Record<string, ReasonClass>;

export type ReasonCode = keyof typeof REASON_CLASS;

export interface Reason {
  code: ReasonCode;
  text: string;
}

export function reason(code: ReasonCode, text: string): Reason {
  return { code, text };
}

export type DecisionStatus = 'approved' | 'skip' | 'blocked' | 'wait';

/** One hard rule settles it; missing data outranks a condition that may still change. */
export function decisionStatus(reasons: readonly Reason[]): DecisionStatus {
  const has = (c: ReasonClass) => reasons.some(r => REASON_CLASS[r.code] === c);
  if (has('hard')) return 'skip';
  if (has('data')) return 'blocked';
  if (has('transient')) return 'wait';
  return 'approved';
}
