// The long-dated YES premium at prices that were really quoted: which markets
// the forward record takes, and when it says stop.
//
// The backtest (premium.ts) enters at midpoints. This judges two records that
// begin with a real book: buying NO at the ask, and resting one NO bid. Both
// are hypothetical, and both have their kill criteria fixed here, before the
// first row was written.
import { clusterBootstrap, clusterRatio, type Interval } from './cluster';
import { PREMIUM_RULE } from './premium';
import { mulberry32 } from './rng';

const DAY_MS = 86_400_000;

export const PREMIUM_FORWARD = {
  /** volume so far, in place of the backtest's final volume */
  minVolumeUsd: 1_000,
  /** the oldest entry the backtest priced: past it lies a backlog it says nothing about */
  maxAgeDays: 30,
};

export interface OpenMarketFacts {
  yesNo: boolean;
  negRisk: boolean;
  sports: boolean;
  startMs: number;
  endMs: number;
  volumeUsd: number;
}

/** What the rule needs from the listing alone; empty = worth fetching a book for. */
export function premiumListed(m: OpenMarketFacts, nowMs: number): string {
  const age = nowMs - m.startMs;
  if (!m.yesNo) return 'not yes/no';
  if (m.negRisk) return 'neg-risk';
  if (m.sports) return 'sports';
  if (age < PREMIUM_RULE.minAgeMs) return 'too new';
  if (age > PREMIUM_FORWARD.maxAgeDays * DAY_MS) return 'too old';
  if (m.endMs - nowMs < PREMIUM_RULE.minDaysLeft * DAY_MS) return 'horizon';
  if (!(m.volumeUsd >= PREMIUM_FORWARD.minVolumeUsd)) return 'volume';
  return '';
}

export const premiumPriced = (yesMid: number): boolean => yesMid >= PREMIUM_RULE.minMid && yesMid <= PREMIUM_RULE.maxMid;

// ───────────────────────────── taking NO at the ask ─────────────────────────────

export interface ForwardCandidate {
  conditionId: string;
  event: string;
  /** NO ask, NO midpoint and taker fee per share when the market was found */
  ask: number;
  mid: number;
  fee: number;
  foundMs: number;
  /** published end date when found */
  endMs: number;
  /** what a NO share paid; undefined until the venue has ruled */
  payout?: number;
  scoredMs?: number;
}

interface Stamp {
  microsSinceUnixEpoch: bigint;
}
const ms = (t: Stamp) => Number(t.microsSinceUnixEpoch / 1000n);

/** `shadow_candidate.kind` of this record. */
export const PREMIUM = 'premium';

/** The columns of `shadow_candidate` that are read. */
export interface PremiumCandidateRow {
  kind: string;
  grp: string;
  conditionId: string;
  eventId: string;
  entryPrice: number;
  midPrice: number;
  feePerShare: number;
  detail: string;
  foundAt: Stamp;
  payout?: number;
  scoredAt?: Stamp;
}

function endOfMarket(detail: string): number {
  try {
    const end = (JSON.parse(detail) as { endMs?: unknown } | null)?.endMs;
    return typeof end === 'number' ? end : Infinity;
  } catch {
    return Infinity;
  }
}

const toForward = (c: PremiumCandidateRow): ForwardCandidate => ({
  conditionId: c.conditionId,
  event: c.eventId || c.conditionId,
  ask: c.entryPrice,
  mid: c.midPrice,
  fee: c.feePerShare,
  foundMs: ms(c.foundAt),
  endMs: endOfMarket(c.detail),
  payout: c.payout,
  scoredMs: c.scoredAt && ms(c.scoredAt),
});

export type Verdict = `collecting${string}` | `failed: ${string}` | `passed: ${string}`;

/** Fixed 2026-12-29. */
export const FORWARD_KILL = {
  /** first verdict, and the full one */
  firstDays: 60,
  fullDays: 120,
  /** the loss rate is read on entries this old, once there are enough of them */
  agedDays: 45,
  minAged: 30,
  /** half of the backtest's gross edge of 9 points */
  maxMedianCost: 0.045,
  /** a market counts as due this long after its published end */
  graceDays: 7,
  minEvents: 40,
};

export interface ForwardResult {
  n: number;
  events: number;
  scored: number;
  /** since the first entry */
  days: number;
  /** mean YES midpoint at entry, over all and over the aged entries */
  meanYes: number;
  aged: { n: number; meanYes: number; /** share that has already paid YES: it can only grow */ yesRate: number };
  /** median of ask − mid + fee, against the 1¢ + fee the backtest assumed */
  medianCost?: number;
  /** net per share of what has resolved so far. YES resolves early, so this leans to losses */
  scoredNet: Interval;
  scoredPerDollarYear: Interval;
  /** net per share where the published end has passed, unruled markets counted as lost: the unbiased row */
  dueNet: Interval;
  verdict: Verdict;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : 0);
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const isDue = (endMs: number, nowMs: number) => endMs + FORWARD_KILL.graceDays * DAY_MS <= nowMs;
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const cents = (x: number) => `${(100 * x).toFixed(1)}¢`;

export function premiumForward(rows: ForwardCandidate[], nowMs: number): ForwardResult {
  const K = FORWARD_KILL;
  const net = (r: ForwardCandidate) => (r.payout ?? 0) - r.ask - r.fee;
  const aged = rows.filter(r => nowMs - r.foundMs >= K.agedDays * DAY_MS);
  const scored = rows.filter(r => r.payout !== undefined);
  const due = rows.filter(r => isDue(r.endMs, nowMs));
  const days = rows.length ? (nowMs - Math.min(...rows.map(r => r.foundMs))) / DAY_MS : 0;
  const out = {
    n: rows.length,
    events: new Set(rows.map(r => r.event)).size,
    scored: scored.length,
    days,
    meanYes: mean(rows.map(r => 1 - r.mid)),
    aged: { n: aged.length, meanYes: mean(aged.map(r => 1 - r.mid)), yesRate: mean(aged.map(r => (r.payout === undefined ? 0 : 1 - r.payout))) },
    medianCost: median(rows.map(r => r.ask - r.mid + r.fee)),
    scoredNet: clusterBootstrap(scored.map(r => ({ cluster: r.event, value: net(r) }))),
    scoredPerDollarYear: clusterRatio(scored.map(r => ({ cluster: r.event, num: net(r), den: ((r.ask + r.fee) * Math.max(1, ((r.scoredMs ?? nowMs) - r.foundMs) / DAY_MS)) / 365 }))),
    dueNet: clusterBootstrap(due.map(r => ({ cluster: r.event, value: net(r) }))),
  };
  return { ...out, verdict: forwardVerdict(out) };
}

export type PremiumForwardRow = ForwardResult & { group: string };

/** Everything found, then each group on its own. Only the first row's verdict was fixed in advance. */
export function premiumForwardRows(candidates: Iterable<PremiumCandidateRow>, nowMs: number): PremiumForwardRow[] {
  const all = [...candidates].filter(c => c.kind === PREMIUM);
  if (all.length === 0) return [];
  const row = (group: string, cs: PremiumCandidateRow[]) => ({ group, ...premiumForward(cs.map(toForward), nowMs) });
  return [row('all', all), ...[...new Set(all.map(c => c.grp))].sort().map(g => row(g, all.filter(c => c.grp === g)))];
}

function forwardVerdict(r: Omit<ForwardResult, 'verdict'>): Verdict {
  const K = FORWARD_KILL;
  if (r.days < K.firstDays) return `collecting: day ${Math.floor(r.days)} of ${K.firstDays}`;
  if (r.medianCost! > K.maxMedianCost) return `failed: NO costs a median ${cents(r.medianCost!)} over the midpoint, more than half the measured edge; not collectable as a taker`;
  if (r.aged.n < K.minAged) return `collecting: ${r.aged.n} of ${K.minAged} entries are ${K.agedDays} days old`;
  if (r.aged.yesRate >= r.aged.meanYes) return `failed: ${pct(r.aged.yesRate)} of the aged entries already paid YES, priced at ${pct(r.aged.meanYes)}; the premium is not there`;
  if (r.days < K.fullDays || r.dueNet.clusters < K.minEvents) return `collecting: past the first check; ${r.dueNet.clusters} of ${K.minEvents} events due, day ${Math.floor(r.days)} of ${K.fullDays}`;
  return r.dueNet.low > 0 ? `passed: ${cents(r.dueNet.mean)} a share at the ask, interval above zero` : 'failed: the interval at the ask includes zero';
}

// ───────────────────────────── resting a NO bid ─────────────────────────────

export const HELD_BID = {
  policy: 'premium-no',
  notionalUsd: 25,
  /** taken down after this long, or when the market leaves the rule */
  maxDays: 30,
};

export interface QuoteFacts {
  policy: string;
  conditionId: string;
  event: string;
  price: number;
  filledShares: number;
  placedMs: number;
  markoutOneMin?: number;
  markoutFiveMin?: number;
  markoutThirtyMin?: number;
  settledPnlUsd?: number;
}

/** Fixed 2026-12-29. */
export const HELD_BID_KILL = {
  minFillRate: 0.2,
  fillAfterDays: 14,
  minQuotes: 30,
  minFills: 300,
  minMarkets: 40,
  /** the 30-minute markout has to reach half a cent somewhere in its interval */
  minMarkout: 0.005,
  /** events due before the maker's result is compared with the taker's */
  minEvents: 40,
};

export interface QuotePolicyResult {
  policy: string;
  quotes: number;
  filled: number;
  /** share of quotes with any fill; held bids count once they are 14 days old, others while unfilled ones are still stored */
  fillRate?: number;
  fillRateOf: number;
  marketsFilled: number;
  markoutOneMin: Interval;
  markoutFiveMin: Interval;
  markoutThirtyMin: Interval;
  /** dollars per filled share at resolution, for markets that were due; explained by the markouts, never added to them */
  settled?: Interval;
  /** the same minus what a taker made per share on every market the rule found */
  overTaker?: { mean: number; low: number; high: number; events: number };
  verdict?: Verdict;
}

/** Unfilled quotes of the other policies are deleted after a day, so only the last day has both kinds. */
const UNFILLED_KEPT_MS = DAY_MS;

/**
 * Every quoting policy next to the held NO bid, over the days the held bid has
 * run. Hypothetical fills from the real tape.
 */
export function heldBids(quotes: QuoteFacts[], takers: ForwardCandidate[], nowMs: number): QuotePolicyResult[] {
  const held = quotes.filter(q => q.policy === HELD_BID.policy);
  if (held.length === 0) return [];
  const since = Math.min(...held.map(q => q.placedMs));
  const endOf = new Map(takers.map(c => [c.conditionId, c.endMs]));
  const due = takers.filter(c => isDue(c.endMs, nowMs));
  const policies = [...new Set(quotes.map(q => q.policy))].sort((a, b) => Number(b === HELD_BID.policy) - Number(a === HELD_BID.policy) || (a < b ? -1 : 1));
  return policies.map(policy => {
    const mine = quotes.filter(q => q.policy === policy && !(q.placedMs < since));
    const isHeld = policy === HELD_BID.policy;
    const filled = mine.filter(q => q.filledShares > 0);
    const rated = mine.filter(q => (isHeld ? nowMs - q.placedMs >= HELD_BID_KILL.fillAfterDays * DAY_MS : nowMs - q.placedMs < UNFILLED_KEPT_MS));
    const markout = (f: (q: QuoteFacts) => number | undefined) => clusterBootstrap(filled.flatMap(q => (f(q) === undefined ? [] : [{ cluster: q.event, value: f(q)! }])));
    const out: QuotePolicyResult = {
      policy,
      quotes: mine.length,
      filled: filled.length,
      fillRate: rated.length ? rated.filter(q => q.filledShares > 0).length / rated.length : undefined,
      fillRateOf: rated.length,
      marketsFilled: new Set(filled.map(q => q.conditionId)).size,
      markoutOneMin: markout(q => q.markoutOneMin),
      markoutFiveMin: markout(q => q.markoutFiveMin),
      markoutThirtyMin: markout(q => q.markoutThirtyMin),
    };
    if (!isHeld) return out;
    // a filled bid nobody has settled by now counts as lost, like the taker's row
    const maker = filled.filter(q => isDue(endOf.get(q.conditionId) ?? Infinity, nowMs)).map(q => ({ cluster: q.event, num: q.settledPnlUsd ?? -q.price * q.filledShares, den: q.filledShares }));
    out.settled = clusterRatio(maker);
    out.overTaker = ratioDifference(
      maker,
      due.map(c => ({ cluster: c.event, num: (c.payout ?? 0) - c.ask - c.fee, den: 1 }))
    );
    return { ...out, verdict: heldBidVerdict(out) };
  });
}

/** The columns of `shadow_quote` that are read. */
export interface HeldQuoteRow extends Omit<QuoteFacts, 'event' | 'placedMs'> {
  eventId: string;
  placedAt: Stamp;
}

export function heldBidRows(quotes: Iterable<HeldQuoteRow>, candidates: Iterable<PremiumCandidateRow>, nowMs: number): QuotePolicyResult[] {
  const facts = [...quotes].map(q => ({ ...q, event: q.eventId || q.conditionId, placedMs: ms(q.placedAt) }));
  return heldBids(facts, [...candidates].filter(c => c.kind === PREMIUM).map(toForward), nowMs);
}

interface RatioRow {
  cluster: string;
  num: number;
  den: number;
}

/** Ratio of `a` minus ratio of `b`, drawing the same events for both: they share outcomes. */
function ratioDifference(a: RatioRow[], b: RatioRow[]): QuotePolicyResult['overTaker'] {
  const by = new Map<string, [number, number, number, number]>();
  const add = (rows: RatioRow[], at: 0 | 2) => {
    for (const r of rows) {
      const c = by.get(r.cluster) ?? [0, 0, 0, 0];
      c[at] += r.num;
      c[at + 1] += r.den;
      by.set(r.cluster, c);
    }
  };
  add(a, 0);
  add(b, 2);
  const cs = [...by.values()];
  const diff = (xs: [number, number, number, number][]) => {
    const s = xs.reduce((t, c) => [t[0] + c[0], t[1] + c[1], t[2] + c[2], t[3] + c[3]], [0, 0, 0, 0]);
    return s[1] > 0 && s[3] > 0 ? s[0] / s[1] - s[2] / s[3] : undefined;
  };
  const point = diff(cs);
  if (point === undefined) return undefined;
  const rng = mulberry32(42);
  const draws: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const d = diff(cs.map(() => cs[Math.floor(rng() * cs.length)]));
    if (d !== undefined) draws.push(d);
  }
  draws.sort((x, y) => x - y);
  const q = (p: number) => draws[Math.min(draws.length - 1, Math.floor(p * draws.length))];
  return { mean: point, low: q(0.025), high: q(0.975), events: new Set(a.map(r => r.cluster)).size };
}

function heldBidVerdict(r: QuotePolicyResult): Verdict {
  const K = HELD_BID_KILL;
  if (r.fillRateOf >= K.minQuotes && r.fillRate! < K.minFillRate) return `failed: ${pct(r.fillRate!)} of quotes filled after ${K.fillAfterDays} days; there is no flow to supply`;
  const m = r.markoutThirtyMin;
  if (m.n >= K.minFills && r.marketsFilled >= K.minMarkets && m.high < K.minMarkout) return `failed: the 30-minute markout is at most ${cents(m.high)}; adverse selection eats it`;
  const d = r.overTaker;
  if (!d || d.events < K.minEvents) return `collecting: ${m.n} of ${K.minFills} fills marked, ${d?.events ?? 0} of ${K.minEvents} filled events due`;
  if (d.mean <= 0) return `failed: a filled bid earned ${cents(-d.mean)} a share less than taking; the maker seat adds nothing`;
  return d.low > 0 ? `passed: ${cents(d.mean)} a share over taking, interval above zero` : 'collecting: ahead of taking, but the interval includes zero';
}
