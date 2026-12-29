// Do listed options know something about crypto threshold markets that the
// market does not? Three bands are drawn at the same moment for the same
// market (path_band): around the options' probability, around the market's own
// price, and a random walk's. This adds up how they did.
//
// Bands are kept for two weeks and the question takes three, so each event (one
// asset, one expiry) is reduced to sums while its bands are still there. The
// event is also the unit of evidence: its strikes all settle on one price.
import { bandCentre } from './implied';
import { bandCovers, bandLoss, type ScoredBand } from './pathscore';
import { mulberry32 } from './rng';

export interface OptionsLabels {
  options: string;
  market: string;
  walk: string;
}

export interface OptionsEventSummary {
  asset: string;
  expiryMs: number;
  firstMadeMin: number;
  /** forecasts scored for both the options and the market */
  n: number;
  markets: number;
  lossOptions: number;
  lossMarket: number;
  coveredOptions: number;
  coveredMarket: number;
  /** those the random walk forecast too, and the options' loss on them */
  nWalk: number;
  lossWalk: number;
  lossOptionsOnWalk: number;
  /** Σ |options − market|, in probability */
  absGap: number;
  /** Σ gap × (last price before expiry − price then) and Σ gap²: their ratio is the share of the gap that closed */
  closed: number;
  gapSquared: number;
}

/** Sums over the scored bands of one event. Undefined while nothing is scored. */
export function summarizeOptionsEvent(asset: string, expiryMs: number, rows: (ScoredBand & { priceAtMade: number })[], labels: OptionsLabels): OptionsEventSummary | undefined {
  const key = (r: ScoredBand) => `${r.market}|${r.madeAtMin}|${r.horizonMin}`;
  const of = (model: string) => new Map(rows.filter(r => r.model === model).map(r => [key(r), r]));
  const [options, market, walk] = [of(labels.options), of(labels.market), of(labels.walk)];
  const last = new Map<string, ScoredBand>();
  for (const r of options.values()) {
    const old = last.get(r.market);
    if (!old || r.madeAtMin + r.horizonMin > old.madeAtMin + old.horizonMin) last.set(r.market, r);
  }
  const s: OptionsEventSummary = {
    asset, expiryMs, firstMadeMin: Infinity, n: 0, markets: 0, lossOptions: 0, lossMarket: 0, coveredOptions: 0, coveredMarket: 0,
    nWalk: 0, lossWalk: 0, lossOptionsOnWalk: 0, absGap: 0, closed: 0, gapSquared: 0,
  };
  const seen = new Set<string>();
  for (const [k, o] of options) {
    const m = market.get(k);
    if (!m) continue;
    const loss = bandLoss(o, o.realized);
    s.n++;
    seen.add(o.market);
    s.firstMadeMin = Math.min(s.firstMadeMin, o.madeAtMin);
    s.lossOptions += loss;
    s.lossMarket += bandLoss(m, m.realized);
    s.coveredOptions += bandCovers(o, o.realized) ? 1 : 0;
    s.coveredMarket += bandCovers(m, m.realized) ? 1 : 0;
    const w = walk.get(k);
    if (w) {
      s.nWalk++;
      s.lossWalk += bandLoss(w, w.realized);
      s.lossOptionsOnWalk += loss;
    }
    const gap = bandCentre(o.q50, expiryMs - o.madeAtMin * 60_000, o.horizonMin * 60_000) - o.priceAtMade;
    s.absGap += Math.abs(gap);
    s.closed += gap * (last.get(o.market)!.realized - o.priceAtMade);
    s.gapSquared += gap * gap;
  }
  s.markets = seen.size;
  return s.n > 0 ? s : undefined;
}

/** `fitted_param.kind` of the event sums, and the model name of the options' bands. */
export const OPTIONS_IMPLIED = 'options-implied';

/** The event sums the recorder stored; events with nothing scored yet hold null. */
export function optionsSummaries(rows: Iterable<{ kind: string; value: string }>): OptionsEventSummary[] {
  return [...rows].flatMap(r => {
    if (r.kind !== OPTIONS_IMPLIED) return [];
    try {
      const s = JSON.parse(r.value) as OptionsEventSummary | null;
      return s && s.n > 0 ? [s] : [];
    } catch {
      return [];
    }
  });
}

export interface RatioInterval {
  value: number;
  low: number;
  high: number;
}

/** Σnum / Σden, with a 95% interval from resampling whole clusters. */
function ratio(items: { cluster: string; num: number; den: number }[], seed: number, resamples = 2000): RatioInterval {
  const by = new Map<string, { num: number; den: number }>();
  for (const x of items) {
    const c = by.get(x.cluster) ?? { num: 0, den: 0 };
    by.set(x.cluster, { num: c.num + x.num, den: c.den + x.den });
  }
  const cs = [...by.values()];
  const total = (xs: { num: number; den: number }[]) => {
    const den = xs.reduce((s, x) => s + x.den, 0);
    return den > 0 ? xs.reduce((s, x) => s + x.num, 0) / den : 0;
  };
  const value = total(cs);
  // one cluster says nothing about how much clusters differ
  if (cs.length < 2) return { value, low: -Infinity, high: Infinity };
  const rng = mulberry32(seed);
  const draws = Array.from({ length: resamples }, () => total(cs.map(() => cs[Math.floor(rng() * cs.length)]))).sort((a, b) => a - b);
  return { value, low: draws[Math.floor(0.025 * resamples)], high: draws[Math.floor(0.975 * resamples)] };
}

export interface OptionsReport {
  /** events that have expired: only they are counted below */
  events: number;
  openEvents: number;
  days: number;
  n: number;
  markets: number;
  meanGap: number;
  coverageOptions: number;
  coverageMarket: number;
  /** pinball loss, options − market; negative = the options forecast better */
  versusMarket: RatioInterval;
  versusWalk: RatioInterval;
  /** share of the gap the market closed before expiry; 1 = all of it, 0 = none */
  closed: RatioInterval;
  verdict: string;
}

/** Fixed 2026-12-29, before the first band was written. */
const MIN_DAYS = 21;
const MIN_EVENTS = 30;

export function optionsReport(summaries: OptionsEventSummary[], nowMs: number): OptionsReport {
  const done = summaries.filter(s => s.expiryMs <= nowMs && s.n > 0);
  const sum = (f: (s: OptionsEventSummary) => number) => done.reduce((a, s) => a + f(s), 0);
  const n = sum(s => s.n);
  // BTC and ETH move together, so an event is not quite independent of the
  // other asset's on the same day: the wider of the two groupings counts
  const interval = (num: (s: OptionsEventSummary) => number, den: (s: OptionsEventSummary) => number): RatioInterval => {
    const by = (cluster: (s: OptionsEventSummary) => string, seed: number) => ratio(done.map(s => ({ cluster: cluster(s), num: num(s), den: den(s) })), seed);
    const a = by(s => `${s.asset}:${s.expiryMs}`, 21);
    const b = by(s => String(Math.floor(s.expiryMs / 86_400_000)), 22);
    return { value: a.value, low: Math.min(a.low, b.low), high: Math.max(a.high, b.high) };
  };
  const first = Math.min(Infinity, ...summaries.map(s => s.firstMadeMin));
  const r = {
    events: done.length,
    openEvents: summaries.length - done.length,
    days: Number.isFinite(first) ? Math.max(0, (nowMs / 60_000 - first) / 1440) : 0,
    n,
    markets: sum(s => s.markets),
    meanGap: n ? sum(s => s.absGap) / n : 0,
    coverageOptions: n ? sum(s => s.coveredOptions) / n : 0,
    coverageMarket: n ? sum(s => s.coveredMarket) / n : 0,
    versusMarket: interval(s => s.lossOptions - s.lossMarket, s => s.n),
    versusWalk: interval(s => s.lossOptionsOnWalk - s.lossWalk, s => s.nWalk),
    closed: interval(s => s.closed, s => s.gapSquared),
  };
  return { ...r, verdict: verdict(r) };
}

function verdict(r: Omit<OptionsReport, 'verdict'>): string {
  const evidence = `${r.n} forecasts, ${r.events} events, ${r.days.toFixed(1)} days`;
  if (r.days < MIN_DAYS || r.events < MIN_EVENTS) return `collecting: ${evidence}; judged after ${MIN_DAYS} days and ${MIN_EVENTS} expired events`;
  if (!(r.versusMarket.high < 0)) return `failed: options do not forecast the price better than the market itself (${evidence}); no edge`;
  if (!(r.closed.low > 0)) return `failed: options forecast better, but the gap does not close before expiry (${evidence}); not collectable`;
  return `passed: options forecast better and the gap closes before expiry (${evidence}); costs are not in this, so test them next`;
}
