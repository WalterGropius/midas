// What each confirmation has been worth: how often the market then moved the
// way it said, and which confirmations are right and wrong together. Learned
// from realized prices only. A measured weight replaces the constant in
// confirm.ts once the evidence can carry it, and then at the low end of its
// interval, never at the average.
import { wilson } from './backtest';
import { CONFIRMATIONS, type ConfirmationName, type Origin } from './confirm';

/** One decision whose market has moved on since. */
export interface ConfirmRow {
  market: string;
  confirmations: readonly string[];
  /** the side the confirmations spoke for: 1 or -1 */
  predictedDir: number;
  /** where the price went afterwards; 0 = nowhere, which proves nobody right */
  realizedDir: number;
}

export interface ConfirmStat {
  name: string;
  /** decisions it fired on */
  observations: number;
  /** distinct markets behind them: the n of the interval */
  markets: number;
  hitRate: number;
  low: number;
  high: number;
  inUse: boolean;
  /** correlation of being right with each other confirmation, where it can be computed */
  pairs: Record<string, number>;
}

export const MIN_WEIGHT_MARKETS = 50;
/** above this two confirmations are treated as one piece of evidence */
export const MAX_INDEPENDENT_PHI = 0.5;

/** The weight the evidence supports, or undefined while the constant has to do. */
export function measuredWeight(s: { markets: number; low: number }): number | undefined {
  return s.markets >= MIN_WEIGHT_MARKETS && s.low > 0.5 ? s.low : undefined;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function groupBy(rows: readonly ConfirmRow[], key: (r: ConfirmRow) => string): ConfirmRow[][] {
  const out = new Map<string, ConfirmRow[]>();
  for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
  return [...out.values()];
}

const hit = (r: ConfirmRow) => r.realizedDir !== 0 && r.realizedDir === r.predictedDir;

/**
 * Correlation of being right. Two confirmations that fire on one decision vote
 * for the same side, so there they are right or wrong together by construction
 * and the plain phi is always 1. What independence really asks is whether they
 * fire together more often than chance once the outcome is given, so the phi is
 * taken inside the hits and inside the misses (a confirmation is right when it
 * fires on a hit or stays silent on a miss) and pooled.
 */
function phi(strata: ConfirmRow[][][], a: string, b: string): number | undefined {
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (const markets of strata) {
    if (markets.length === 0) continue;
    const share = (name: string) => markets.map(rows => mean(rows.map(r => (r.confirmations.includes(name) ? 1 : 0))));
    const [xs, ys] = [share(a), share(b)];
    const [mx, my] = [mean(xs), mean(ys)];
    for (let i = 0; i < xs.length; i++) {
      ab += (xs[i] - mx) * (ys[i] - my);
      aa += (xs[i] - mx) ** 2;
      bb += (ys[i] - my) ** 2;
    }
  }
  // one of them always or never fired: nothing to correlate
  return aa > 1e-12 && bb > 1e-12 ? ab / Math.sqrt(aa * bb) : undefined;
}

/** Hit rates and correlations of every confirmation, one observation per market. */
export function confirmStats(rows: readonly ConfirmRow[], names: readonly string[] = Object.keys(CONFIRMATIONS)): ConfirmStat[] {
  const strata = [true, false].map(h => groupBy(rows.filter(r => hit(r) === h), r => r.market));
  return names.map(name => {
    const fired = rows.filter(r => r.confirmations.includes(name));
    const perMarket = groupBy(fired, r => r.market).map(rs => mean(rs.map(r => (hit(r) ? 1 : 0))));
    const markets = perMarket.length;
    const hitRate = markets ? mean(perMarket) : 0;
    const { low, high } = wilson(hitRate, markets);
    const pairs: Record<string, number> = {};
    for (const other of names) {
      const r = other === name ? undefined : phi(strata, name, other);
      if (r !== undefined) pairs[other] = r;
    }
    return { name, observations: fired.length, markets, hitRate, low, high, inUse: measuredWeight({ markets, low }) !== undefined, pairs };
  });
}

/** A stored result, `pairs` already parsed. */
export type StoredConfirmStat = Omit<ConfirmStat, 'observations' | 'hitRate' | 'high'>;

export interface ConfirmWeights {
  conf(name: ConfirmationName): number;
  correlated(a: string, b: string): boolean;
}

/**
 * The weights to decide with. The use rule is applied again here, so a stored
 * flag alone cannot raise a weight. The correlation rule has no minimum sample:
 * a chance correlation can only make a stake smaller.
 */
export function confirmWeightsFrom(stats: readonly StoredConfirmStat[]): ConfirmWeights {
  const by = new Map(stats.map(s => [s.name, s]));
  return {
    conf: name => {
      const s = by.get(name);
      return (s?.inUse ? measuredWeight(s) : undefined) ?? CONFIRMATIONS[name].conf;
    },
    correlated: (a, b) => (by.get(a)?.pairs[b] ?? 0) > MAX_INDEPENDENT_PHI || (by.get(b)?.pairs[a] ?? 0) > MAX_INDEPENDENT_PHI,
  };
}

export interface ConfirmReportRow extends Omit<ConfirmStat, 'pairs'> {
  origin: Origin;
  /** the hand-set confidence it would replace */
  constant: number;
  /** confirmations it is counted as one with */
  sameAs: string[];
}

/** What the report shows: the confirmations that have been measured at all. */
export function confirmReportRows(stats: readonly ConfirmStat[]): ConfirmReportRow[] {
  const weights = confirmWeightsFrom(stats);
  const names = Object.keys(CONFIRMATIONS) as ConfirmationName[];
  return names.flatMap(name => {
    const s = stats.find(x => x.name === name);
    if (!s || s.markets === 0) return [];
    const { pairs: _, ...rest } = s;
    return { ...rest, origin: CONFIRMATIONS[name].origin, constant: CONFIRMATIONS[name].conf, sameAs: names.filter(o => o !== name && weights.correlated(name, o)) };
  });
}
