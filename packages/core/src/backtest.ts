// Backtest statistics: what the history of resolved markets says about a rule,
// and how sure that is.
//
// Two mistakes make a backtest lie. Reading a price the rule could not have
// seen, so prices are only reachable through a PriceTape, which refuses to
// look past the moment it is asked about. And counting one event many times:
// thirty "will X win" markets settle on one result, so every interval here
// resamples whole events, never rows.
//
// Pure functions only; fetching lives in apps/engine/src/backtest.
import { carryCostPerShare, DEFAULT_CARRY_LIMITS, screenCarry, type CarryLimits } from './carry';
import { mulberry32 } from './rng';

const DAY_MS = 86_400_000;
const EPS = 1e-9;

export interface TapePoint {
  /** when this price was first knowable: a bar's end, or the instant of a sampled quote */
  tMs: number;
  /** YES price */
  p: number;
}

/** Prices in time order. A decision reads `at`/`window`; only settlement reads `after`. */
export class PriceTape {
  private readonly points: TapePoint[];

  constructor(points: TapePoint[]) {
    this.points = points.filter(x => Number.isFinite(x.tMs) && Number.isFinite(x.p) && x.p >= 0 && x.p <= 1).sort((a, b) => a.tMs - b.tMs);
  }

  get size(): number {
    return this.points.length;
  }

  private lastIndex(asOfMs: number): number {
    let lo = 0;
    let hi = this.points.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.points[mid].tMs <= asOfMs) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /** The last price known at `asOfMs`, unless it is older than `maxAgeMs`. */
  at(asOfMs: number, maxAgeMs = Infinity): number | undefined {
    const pt = this.points[this.lastIndex(asOfMs)];
    return pt && asOfMs - pt.tMs <= maxAgeMs ? pt.p : undefined;
  }

  /** Prices known at `asOfMs`, starting from `fromMs`. */
  window(fromMs: number, asOfMs: number): TapePoint[] {
    return this.points.slice(0, this.lastIndex(asOfMs) + 1).filter(x => x.tMs >= fromMs);
  }

  /** The future of a decision. For replaying an exit or a settlement, never for deciding an entry. */
  after(tMs: number): TapePoint[] {
    return this.points.slice(this.lastIndex(tMs) + 1);
  }
}

/** Median YES price over the hour that ended ten minutes before publication (the rule in trade/decide.ts). */
export function preNewsMedian(tape: PriceTape, newsMs: number): number | undefined {
  const ps = tape
    .window(newsMs - 60 * 60_000, newsMs - 10 * 60_000)
    .map(x => x.p)
    .sort((a, b) => a - b);
  return ps.length >= 3 ? ps[Math.floor(ps.length / 2)] : undefined;
}

// ───────────────────────────── intervals ─────────────────────────────

export interface ClusterValue {
  /** observations that share an outcome share a cluster */
  cluster: string;
  value: number;
}

export interface Interval {
  mean: number;
  low: number;
  high: number;
  /** observations */
  n: number;
  clusters: number;
}

export interface BootstrapOptions {
  resamples?: number;
  /** two-sided coverage, default 0.95 */
  confidence?: number;
  seed?: number;
}

/** Mean with a percentile interval from resampling whole clusters. */
export function clusterBootstrap(rows: ClusterValue[], opts: BootstrapOptions = {}): Interval {
  return clusterRatio(rows.map(r => ({ cluster: r.cluster, num: r.value, den: 1 })), opts);
}

/** Σ num ÷ Σ den, e.g. profit per dollar staked, with the same whole-cluster resampling. */
export function clusterRatio(rows: { cluster: string; num: number; den: number }[], opts: BootstrapOptions = {}): Interval {
  const byCluster = new Map<string, { num: number; den: number }>();
  let n = 0;
  for (const r of rows) {
    if (!Number.isFinite(r.num) || !Number.isFinite(r.den)) continue;
    const c = byCluster.get(r.cluster) ?? { num: 0, den: 0 };
    c.num += r.num;
    c.den += r.den;
    n++;
    byCluster.set(r.cluster, c);
  }
  const cs = [...byCluster.values()];
  if (n === 0) return { mean: 0, low: 0, high: 0, n: 0, clusters: 0 };
  const mean = cs.reduce((s, c) => s + c.num, 0) / cs.reduce((s, c) => s + c.den, 0);
  const B = opts.resamples ?? 2000;
  const tail = (1 - (opts.confidence ?? 0.95)) / 2;
  const rng = mulberry32(opts.seed ?? 42);
  const means: number[] = [];
  for (let b = 0; b < B; b++) {
    let num = 0;
    let den = 0;
    for (let i = 0; i < cs.length; i++) {
      const c = cs[Math.floor(rng() * cs.length)];
      num += c.num;
      den += c.den;
    }
    means.push(num / den);
  }
  means.sort((a, b) => a - b);
  const q = (p: number) => means[Math.min(B - 1, Math.max(0, Math.floor(p * B)))];
  return { mean, low: q(tail), high: q(1 - tail), n, clusters: cs.length };
}

/** Wilson score interval for a rate seen in `n` independent trials. */
export function wilson(rate: number, n: number, z = 1.959964): { low: number; high: number } {
  if (!(n > 0)) return { low: 0, high: 1 };
  const p = Math.min(1, Math.max(0, rate));
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z / d) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { low: Math.max(0, mid - half), high: Math.min(1, mid + half) };
}

// ───────────────────────────────── carry ─────────────────────────────────

export interface ResolvedMarket {
  id: string;
  /** markets of one event settle on one result */
  event: string;
  category: string;
  /** published end date: what a buyer knew about the horizon */
  endMs: number;
  /** when it actually closed: only ever used to settle */
  closedMs: number;
  /** what one YES share paid: 1, 0, or a fraction for a split */
  payoutYes: number;
  feeRate: number;
  sports: boolean;
  tape: PriceTape;
}

export interface CarryAssumptions {
  /** added to the midpoint to get the price a buyer pays: the history holds no spread */
  halfSpread: number;
  /** price edges of the buckets, e.g. [0.95, 0.96, …, 1] */
  bucketEdges?: number[];
  limits?: Partial<CarryLimits>;
  /** what the live screen assumes a favourite wins above its price */
  assumedEdge?: number;
}

export interface CarryEntry {
  market: string;
  event: string;
  category: string;
  tMs: number;
  outcome: 'YES' | 'NO';
  /** midpoint of the favourite */
  mid: number;
  /** price paid: mid + half-spread */
  ask: number;
  /** by the published end date */
  daysLeft: number;
  /** until it closed */
  daysHeld: number;
  feeRate: number;
  /** payout of the favourite */
  payout: number;
}

/** The last bucket stops at 99.5¢: past it a half-spread leaves nothing to win. */
export const CARRY_BUCKETS = [0.95, 0.96, 0.97, 0.98, 0.99, 0.995];
/** Dearest price the venue can quote on its finest common tick. */
const MAX_ASK = 0.999;

const round9 = (x: number) => Math.round(x * 1e9) / 1e9;

function favourite(p: number): { outcome: 'YES' | 'NO'; mid: number } {
  return p >= 0.5 ? { outcome: 'YES', mid: p } : { outcome: 'NO', mid: round9(1 - p) };
}

function entryAt(m: ResolvedMarket, pt: TapePoint, halfSpread: number): CarryEntry {
  const f = favourite(pt.p);
  return {
    market: m.id,
    event: m.event,
    category: m.category,
    tMs: pt.tMs,
    outcome: f.outcome,
    mid: f.mid,
    ask: Math.min(MAX_ASK, round9(f.mid + halfSpread)),
    daysLeft: (m.endMs - pt.tMs) / DAY_MS,
    daysHeld: Math.max(0, m.closedMs - pt.tMs) / DAY_MS,
    feeRate: m.feeRate,
    payout: f.outcome === 'YES' ? m.payoutYes : 1 - m.payoutYes,
  };
}

/** Prices that existed before the market closed; the venue appends a settlement point after it. */
function tradeable(m: ResolvedMarket): TapePoint[] {
  return m.tape.window(-Infinity, m.closedMs - 1);
}

/**
 * The first time the favourite's midpoint was in each price bucket with the
 * end date inside the carry horizon: at most one entry per market per bucket.
 */
export function firstTouches(m: ResolvedMarket, a: CarryAssumptions): Map<number, CarryEntry> {
  const edges = a.bucketEdges ?? CARRY_BUCKETS;
  const lim = { ...DEFAULT_CARRY_LIMITS, ...a.limits };
  const out = new Map<number, CarryEntry>();
  for (const pt of tradeable(m)) {
    const days = (m.endMs - pt.tMs) / DAY_MS;
    if (days < lim.minDays || days > lim.maxDays) continue;
    const { mid } = favourite(pt.p);
    for (let i = 0; i + 1 < edges.length; i++) {
      if (mid + EPS < edges[i] || mid + EPS >= edges[i + 1]) continue;
      if (!out.has(edges[i])) out.set(edges[i], entryAt(m, pt, a.halfSpread));
      break;
    }
  }
  return out;
}

/** The first time a buyer could pay a price inside the carry band: what a scanner would have met. */
export function firstInBand(m: ResolvedMarket, a: CarryAssumptions): CarryEntry | undefined {
  const lim = { ...DEFAULT_CARRY_LIMITS, ...a.limits };
  for (const pt of tradeable(m)) {
    const e = entryAt(m, pt, a.halfSpread);
    if (e.daysLeft < lim.minDays || e.daysLeft > lim.maxDays) continue;
    if (e.ask + EPS >= lim.minPrice && e.ask <= lim.maxPrice + EPS) return e;
  }
  return undefined;
}

/** The first moment the live screen (screenCarry, as it stands) would have bought this market. */
export function firstScreened(m: ResolvedMarket, a: CarryAssumptions): CarryEntry | undefined {
  for (const pt of tradeable(m)) {
    const e = entryAt(m, pt, a.halfSpread);
    const s = screenCarry(
      { price: e.ask, daysToResolution: e.daysLeft, winProb: Math.min(0.999, e.ask + (a.assumedEdge ?? 0.005)), feeRate: m.feeRate, sports: m.sports },
      a.limits
    );
    if (s.ok) return e;
  }
  return undefined;
}

/** One carry position per event, the earliest, which is how the engine trades it. */
export function onePerEvent(entries: CarryEntry[]): CarryEntry[] {
  const first = new Map<string, CarryEntry>();
  for (const e of entries) {
    const held = first.get(e.event);
    if (!held || e.tMs < held.tMs) first.set(e.event, e);
  }
  return [...first.values()];
}

/** Return on the stake, after the taker fee, held to resolution. */
export function carryReturn(e: CarryEntry, feeRate = e.feeRate): number {
  const cost = carryCostPerShare(e.ask, feeRate);
  return cost > 0 ? (e.payout - cost) / cost : 0;
}

export interface EdgeRow {
  n: number;
  events: number;
  /** entries whose favourite did not pay in full */
  losses: number;
  winRate: number;
  meanAsk: number;
  /** win rate minus the price paid, before fees */
  edge: number;
  low: number;
  high: number;
  /** mean taker fee per share */
  fee: number;
  /** mean return on stake after fees */
  net: number;
  netLow: number;
  netHigh: number;
  meanDaysHeld: number;
}

/**
 * Win rate against price. Losses are rare here, and a bootstrap over a sample
 * with none of them reports certainty, so the interval is widened to the
 * Wilson interval with one trial per event whenever that is the wider one.
 */
export function edgeRow(entries: CarryEntry[], opts: BootstrapOptions = {}): EdgeRow {
  const n = entries.length;
  const mean = (f: (e: CarryEntry) => number) => (n ? entries.reduce((s, e) => s + f(e), 0) / n : 0);
  const winRate = mean(e => e.payout);
  const meanAsk = mean(e => e.ask);
  const boot = clusterBootstrap(entries.map(e => ({ cluster: e.event, value: e.payout - e.ask })), opts);
  const w = wilson(winRate, boot.clusters);
  const net = clusterBootstrap(entries.map(e => ({ cluster: e.event, value: carryReturn(e) })), opts);
  // the same widening, carried into returns: a point of win rate is worth 1/cost of return
  const perPoint = mean(e => 1 / Math.max(EPS, carryCostPerShare(e.ask, e.feeRate)));
  return {
    n,
    events: boot.clusters,
    losses: entries.filter(e => e.payout < 1 - EPS).length,
    winRate,
    meanAsk,
    edge: boot.mean,
    low: n ? Math.min(boot.low, w.low - meanAsk) : 0,
    high: n ? Math.max(boot.high, w.high - meanAsk) : 0,
    fee: mean(e => carryCostPerShare(e.ask, e.feeRate) - e.ask),
    net: net.mean,
    netLow: n ? Math.min(net.low, net.mean - (winRate - w.low) * perPoint) : 0,
    netHigh: n ? Math.max(net.high, net.mean + (w.high - winRate) * perPoint) : 0,
    meanDaysHeld: mean(e => e.daysHeld),
  };
}

export type EdgeVerdict = 'supports' | 'weakens' | 'contradicts' | 'no data';

/**
 * What a measured edge says about an assumed one. It supports the assumption
 * when it is at least as large and clearly above zero, contradicts it when the
 * whole interval lies below it, and otherwise weakens it: the assumption may
 * hold, but the history does not show it.
 */
export function compareEdge(m: Pick<EdgeRow, 'n' | 'edge' | 'low' | 'high'>, assumed: number): EdgeVerdict {
  if (m.n === 0) return 'no data';
  if (m.high < assumed) return 'contradicts';
  return m.edge >= assumed && m.low > 0 ? 'supports' : 'weakens';
}

// ─────────────────────────── signal strategies ───────────────────────────

export interface ReplayPlan {
  outcome: 'YES' | 'NO';
  /** price paid per share of `outcome` */
  entry: number;
  /** exits are tested on the bid, as in trade/portfolio.ts; 0 = none */
  targetPrice: number;
  stopPrice: number;
  timeStopMs: number;
}

export interface ReplayExit {
  tMs: number;
  /** bid sold into, or the payout */
  price: number;
  why: 'target' | 'stop' | 'time' | 'resolved' | 'open';
}

/**
 * Follow a position forward on the tape: target, stop and time stop against
 * the bid at the stated half-spread, or the payout once the market settles.
 * `open` marks a position the history ends before closing.
 */
export function replayExit(
  tape: PriceTape,
  entryMs: number,
  plan: ReplayPlan,
  halfSpread: number,
  settled?: { tMs: number; payoutYes: number }
): ReplayExit | undefined {
  const bidOf = (p: number) => Math.max(0, (plan.outcome === 'YES' ? p : 1 - p) - halfSpread);
  let last: ReplayExit | undefined;
  for (const pt of tape.after(entryMs)) {
    if (settled && pt.tMs >= settled.tMs) break;
    const bid = bidOf(pt.p);
    if (plan.timeStopMs > 0 && pt.tMs >= plan.timeStopMs) return { tMs: pt.tMs, price: bid, why: 'time' };
    if (plan.targetPrice > 0 && bid >= plan.targetPrice) return { tMs: pt.tMs, price: bid, why: 'target' };
    if (plan.stopPrice > 0 && bid <= plan.stopPrice) return { tMs: pt.tMs, price: bid, why: 'stop' };
    last = { tMs: pt.tMs, price: bid, why: 'open' };
  }
  if (settled) return { tMs: settled.tMs, price: plan.outcome === 'YES' ? settled.payoutYes : 1 - settled.payoutYes, why: 'resolved' };
  return last;
}
