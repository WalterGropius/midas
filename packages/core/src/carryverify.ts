// Can the carry reflex tell a settled favourite from one that will still lose?
//
// Buying outcomes that look decided earns pennies and loses dollars on every
// false positive, so the only edge carry could have is a lower false-positive
// rate than the price implies. Each candidate is put in a group by what the
// reflex said when it was found, and only its resolution says who was right.
// No trade, no gate and no threshold depends on any of this.
import { clusterBootstrap, wilson } from './backtest';

export type CarryGroup = 'verified' | 'not-verified' | 'unsure';
export const CARRY_GROUPS: readonly CarryGroup[] = ['verified', 'not-verified', 'unsure'];

/** Highest probability of a contested result that still counts as "settled". */
const SETTLED_MAX = 0.1;

export interface CarryJudgement {
  /** probability that the favoured outcome is contested and does not stand */
  prob: number;
  /** who answered; 'heuristic' is a word list, not a verdict */
  provider: string;
}

/** A decision model answered, as opposed to nobody or the built-in word list. */
export const isModelVerdict = (j: CarryJudgement | undefined): j is CarryJudgement => j !== undefined && j.provider !== 'heuristic' && j.provider !== 'none' && Number.isFinite(j.prob);

/** `vetoAt` is the reflex's own firing threshold. Between the two bounds, and without a model, nothing was verified. */
export function carryGroup(j: CarryJudgement | undefined, vetoAt: number): CarryGroup {
  if (!isModelVerdict(j)) return 'unsure';
  return j.prob >= vetoAt ? 'not-verified' : j.prob <= SETTLED_MAX ? 'verified' : 'unsure';
}

/** A `shadow_candidate` row, or anything shaped like one. */
export interface CarryShadowRow {
  kind: string;
  grp: string;
  conditionId: string;
  eventId: string;
  entryPrice: number;
  status: string;
  payout?: number | undefined;
  disputed?: boolean | undefined;
  detail: string;
  foundAt: { microsSinceUnixEpoch: bigint };
}

export interface CarryGroupRow {
  grp: CarryGroup;
  found: number;
  /** resolved, and scored once from the payout */
  n: number;
  events: number;
  disputed: number;
  /** share of the stake that paid nothing: a 50/50 settlement counts half */
  lossRate: number;
  /** 1 − price paid: how often the market expected to be wrong */
  impliedLossRate: number;
  /** lossRate − impliedLossRate with its 95% interval over whole events; negative = better than the price */
  diff: number;
  low: number;
  high: number;
}

export interface CarryVerifyRules {
  minVerified: number;
  minPerDay: number;
  maxDays: number;
  /** days watched before the arrival rate is judged */
  minDaysWatched: number;
}

/** Fixed 2026-12-29, before the first candidate was recorded. */
export const CARRY_VERIFY_RULES: CarryVerifyRules = { minVerified: 300, minPerDay: 5, maxDays: 90, minDaysWatched: 7 };

export interface CarryVerifyReport {
  groups: CarryGroupRow[];
  /** verified candidates found per day, leaving out the backlog of the first day; undefined until a day has passed */
  verifiedPerDay?: number;
  /** days from the start until `minVerified` candidates will have been found, at that rate */
  projectedDays?: number;
  verdict: string;
}

const DAY_MS = 86_400_000;
const foundMs = (r: CarryShadowRow) => Number(r.foundAt.microsSinceUnixEpoch / 1000n);

function judged(r: CarryShadowRow): boolean {
  try {
    return typeof (JSON.parse(r.detail) as { prob?: unknown }).prob === 'number';
  } catch {
    return false;
  }
}

function groupRow(grp: CarryGroup, rows: CarryShadowRow[]): CarryGroupRow {
  const mine = rows.filter(r => r.grp === grp);
  const scored = mine.filter(r => r.status === 'scored' && r.payout !== undefined);
  const n = scored.length;
  const mean = (f: (r: CarryShadowRow) => number) => (n ? scored.reduce((s, r) => s + f(r), 0) / n : 0);
  const lossRate = mean(r => 1 - r.payout!);
  const impliedLossRate = mean(r => 1 - r.entryPrice);
  const boot = clusterBootstrap(scored.map(r => ({ cluster: r.eventId || r.conditionId, value: r.entryPrice - r.payout! })));
  // losses are rare: resampling a sample without one would report certainty, so
  // the interval is never narrower than Wilson's with one trial per event
  const w = wilson(lossRate, boot.clusters);
  return {
    grp,
    found: mine.length,
    n,
    events: boot.clusters,
    disputed: scored.filter(r => r.disputed).length,
    lossRate,
    impliedLossRate,
    diff: lossRate - impliedLossRate,
    low: n ? Math.min(boot.low, w.low - impliedLossRate) : 0,
    high: n ? Math.max(boot.high, w.high - impliedLossRate) : 0,
  };
}

/** The three groups and what the pre-registered kill criteria say about them. */
export function carryVerifyReport(all: Iterable<CarryShadowRow>, nowMs: number, rules: CarryVerifyRules = CARRY_VERIFY_RULES): CarryVerifyReport {
  const rows = [...all].filter(r => r.kind === 'carry');
  const groups = CARRY_GROUPS.map(g => groupRow(g, rows));
  const verified = groups[0];
  // the clock starts when a model first answers: without one nothing is being measured
  const start = rows.filter(judged).reduce((t, r) => Math.min(t, foundMs(r)), Infinity);
  if (!Number.isFinite(start)) {
    return { groups, verdict: rows.length ? 'collecting: no decision model has judged a candidate yet, so nothing is verified; a System-1 provider is needed' : 'collecting: no candidate yet' };
  }
  const days = (nowMs - start) / DAY_MS;
  const perDay = days > 1 ? rows.filter(r => r.grp === 'verified' && foundMs(r) >= start + DAY_MS).length / (days - 1) : undefined;
  const missing = Math.max(0, rules.minVerified - verified.found);
  // once enough were found, only their resolutions are still awaited
  const projectedDays = perDay === undefined || missing === 0 ? undefined : perDay > 0 ? days + missing / perDay : Infinity;
  const out = { groups, verifiedPerDay: perDay, projectedDays };
  if (verified.n >= rules.minVerified) {
    const better = verified.lossRate < verified.impliedLossRate / 2 && verified.high < 0;
    const rates = `verified favourites lost ${pct(verified.lossRate)} against ${pct(verified.impliedLossRate)} implied (n=${verified.n}, ${verified.events} events)`;
    return { ...out, verdict: better ? `passed: ${rates}, under half with the interval below zero` : `failed: ${rates}; verification adds nothing, retire carry` };
  }
  const pace = perDay === undefined || projectedDays === undefined ? '' : `, ${perDay.toFixed(1)} a day, ${rules.minVerified} after about ${Number.isFinite(projectedDays) ? `${Math.ceil(projectedDays)} days` : 'never'}`;
  if (days >= rules.minDaysWatched && perDay !== undefined && perDay < rules.minPerDay && projectedDays !== undefined && projectedDays > rules.maxDays) {
    return { ...out, verdict: `failed: too few verified candidates${pace}; stop` };
  }
  return { ...out, verdict: `collecting: ${verified.n} of ${rules.minVerified} verified candidates resolved, ${verified.found} found${pace}` };
}

const pct = (x: number) => `${(100 * x).toFixed(2)}%`;
