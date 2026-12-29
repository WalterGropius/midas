// The evidence pipeline as an experiment. Which search tool feeds a forecast,
// whether speculation in the archive is shown, whether running notes are: each
// is a choice that can move the score more than the model does (ForecastGym,
// arXiv 2611.23045: up to 0.043 Brier between search tools), so none is changed
// on taste. This module holds the rules and the arithmetic; nothing here does I/O.
import { clusterBootstrap } from './backtest';
import { brier } from './prob';
import { mulberry32 } from './rng';
import { fnv1a64 } from './text';

// ─────────────────────────── speculation rule ───────────────────────────

const SPECULATIVE =
  /\b(may|might|could|would|likely|unlikely|possibl[ey]|perhaps|reportedly|allegedly|rumou?r(s|ed)?|speculat\w*|expected to|set to|poised to|on track to|weigh(s|ing)?|consider(s|ing)?|mull(s|ing)?|eye(s|ing)|hint(s|ed)? at|predict(s|ed|ions?)?|forecasts?|odds|chances?|outlook|analysts?|pundits?|experts?|opinion|what (if|to expect|to watch)|sources say|people familiar|in talks)\b|\?/i;
// Something that happened, by somebody entitled to do or publish it.
const FACTUAL =
  /\b(announced|approved|rejected|signed|vetoed|voted|ruled|dismissed|convicted|acquitted|indicted|charged|resigned|withdr(e|a)w|withdrawn|elected|won|lost|defeated|certified|confirmed|appointed|fired|died|killed|launched|filed|published|released|recalled|suspended|cancell?ed|postponed|raised|lowered|cut|hiked|held|rose|fell|climbed|dropped|totall?ed|beat|missed|passed|enacted|sworn in|ceasefire took effect)\b/i;

// "could cut", "expected to be approved": the verb of a prospect, not of an act
const PROSPECT = /\b(may|might|could|would|can|will|should|to)\s+(not\s+|soon\s+|\w+ly\s+)?(be\s+|have\s+)?\w+/gi;

/**
 * An item that only says what might happen: a speculative turn of phrase in
 * the headline, and no completed act there or in the summary. A plainly worded
 * headline is kept whatever its summary wonders about, because on real feeds
 * most summaries of real events do (checked by eye on 176 items, 2026-12-29).
 */
export function isSpeculation(headline: string, summary = ''): boolean {
  return SPECULATIVE.test(headline) && !FACTUAL.test(`${headline}. ${summary}`.replace(PROSPECT, ' '));
}

// ─────────────────────────── source experiment ───────────────────────────

/** The tool a question is given for the whole experiment: a coin that always lands the same way for one market. */
export function assignSource(experimentId: string, conditionId: string, sources: readonly string[]): string {
  // FNV alone barely mixes a change in the last characters, so its value only seeds a generator that does
  const u = mulberry32(parseInt(fnv1a64(`${experimentId}|${conditionId}`).slice(-8), 16))();
  return sources[Math.floor(u * sources.length)];
}

export interface SourceExperiment {
  id: string;
  sources: string[];
  fromMs: number;
  toMs: number;
}

/** One supervisor forecast and what became of it. */
export interface EvidenceObs {
  source: string;
  market: string;
  /** markets of one event settle together; '' = the market stands alone */
  event: string;
  atMs: number;
  prob: number;
  /** price when the news broke: fixed before any search ran, so it may be used to remove noise */
  priceBefore: number;
  costUsd: number;
  /** resolution and when it was recorded; absent while open */
  y?: number;
  resolvedMs?: number;
}

export interface EvidenceRules {
  /** resolved events each source needs before the one and only judgement */
  minEvents: number;
  /** after the last assignment, how long markets get to resolve */
  graceDays: number;
}

/**
 * Fixed 2026-12-29, before any data. Brier minus the price's Brier has a
 * standard deviation near 0.15 per question, so 150 events a side put the 95%
 * half-width at about 0.034: enough to see a gap as large as the published 0.043.
 */
export const DEFAULT_EVIDENCE_RULES: EvidenceRules = { minEvents: 150, graceDays: 120 };

export interface EvidenceSourceRow {
  source: string;
  /** distinct markets forecast, resolved or not */
  questions: number;
  resolvedEvents: number;
  /** absent until something resolved; the interval needs two events */
  brier?: number;
  low?: number;
  high?: number;
  /** Brier minus that of the price before the news, on the same events; negative = better than the price */
  vsPrice?: number;
  /** model and search calls of the supervisor, per question */
  costPerQuestion: number;
}

export interface EvidenceComparison {
  /** first source minus second, in Brier net of the price's; negative = the first is better */
  diff: number;
  low: number;
  high: number;
  events: [number, number];
}

interface Stamp {
  microsSinceUnixEpoch: bigint;
}
const ms = (t: Stamp) => Number(t.microsSinceUnixEpoch / 1000n);

/** The columns read, so the engine's cache and the browser's rows both fit. */
export interface EvidenceSignalRow {
  ref: string;
  layer: string;
  conditionId: string;
  evidenceSource: string;
  probMarket: number;
  costUsd: number;
  createdAt: Stamp;
}

export interface EvidenceSampleRow {
  component: string;
  refId: string;
  prob: number;
  outcome?: number;
  eventId: string;
  resolvedAt?: Stamp;
}

/** Only the supervisor searches, so only its own probability is scored, against resolutions. */
export function evidenceObs(signals: Iterable<EvidenceSignalRow>, samples: Iterable<EvidenceSampleRow>): EvidenceObs[] {
  const byRef = new Map([...samples].filter(s => s.component === 'pro:resolution').map(s => [s.refId.split('|')[0], s]));
  const out: EvidenceObs[] = [];
  for (const s of signals) {
    // '' = made before the source was recorded; 'none' = nothing was searched
    if (s.layer !== 'pro' || !s.evidenceSource || s.evidenceSource === 'none') continue;
    const x = byRef.get(s.ref);
    if (!x) continue;
    out.push({
      source: s.evidenceSource,
      market: s.conditionId,
      event: x.eventId,
      atMs: ms(s.createdAt),
      prob: x.prob,
      priceBefore: s.probMarket,
      costUsd: s.costUsd,
      y: x.outcome,
      resolvedMs: x.resolvedAt && ms(x.resolvedAt),
    });
  }
  return out;
}

export const EXPERIMENT_PREFIX = 'evidence:source:';

/** The experiment a `fitted_param` row describes, or undefined when it holds something else. */
export function parseExperiment(row: { key: string; value: string }): SourceExperiment | undefined {
  if (!row.key.startsWith(EXPERIMENT_PREFIX)) return undefined;
  let v: Partial<SourceExperiment> | null;
  try {
    v = JSON.parse(row.value) as Partial<SourceExperiment> | null;
  } catch {
    return undefined;
  }
  if (!v || !Array.isArray(v.sources) || v.sources.length !== 2 || !Number.isFinite(v.fromMs) || !Number.isFinite(v.toMs)) return undefined;
  return { id: row.key.slice(EXPERIMENT_PREFIX.length), sources: v.sources, fromMs: v.fromMs!, toMs: v.toMs! };
}

export function latestExperiment(rows: Iterable<{ key: string; value: string }>): SourceExperiment | undefined {
  return [...rows]
    .map(parseExperiment)
    .filter((x): x is SourceExperiment => x !== undefined)
    .sort((a, b) => b.fromMs - a.fromMs)[0];
}

/** One value per event and source: forecasts on a market are averaged, then its event's markets. */
function perEvent(rows: readonly EvidenceObs[], value: (r: EvidenceObs & { y: number }) => number): Map<string, number> {
  const markets = new Map<string, { event: string; sum: number; n: number }>();
  for (const r of rows) {
    if (r.y === undefined) continue;
    const m = markets.get(r.market) ?? { event: r.event || r.market, sum: 0, n: 0 };
    m.sum += value({ ...r, y: r.y });
    m.n++;
    markets.set(r.market, m);
  }
  const events = new Map<string, number[]>();
  for (const m of markets.values()) events.set(m.event, [...(events.get(m.event) ?? []), m.sum / m.n]);
  return new Map([...events].map(([e, xs]) => [e, xs.reduce((a, b) => a + b, 0) / xs.length]));
}

const usable = (r: EvidenceObs) => [r.prob, r.priceBefore, r.costUsd].every(Number.isFinite);
const netBrier = (r: { prob: number; priceBefore: number; y: number }) => brier(r.prob, r.y) - brier(r.priceBefore, r.y);
const meanOf = (xs: Iterable<number>) => {
  let s = 0;
  let n = 0;
  for (const x of xs) {
    s += x;
    n++;
  }
  return n ? s / n : NaN;
};

export function evidenceTable(rows: readonly EvidenceObs[]): EvidenceSourceRow[] {
  const good = rows.filter(usable);
  return [...new Set(good.map(r => r.source))].sort().map(source => {
    const mine = good.filter(r => r.source === source);
    const scores = perEvent(mine, r => brier(r.prob, r.y));
    const questions = new Set(mine.map(r => r.market)).size;
    const row: EvidenceSourceRow = { source, questions, resolvedEvents: scores.size, costPerQuestion: mine.reduce((s, r) => s + r.costUsd, 0) / questions };
    if (scores.size === 0) return row;
    const ci = clusterBootstrap([...scores].map(([cluster, v]) => ({ cluster, value: v })));
    return { ...row, brier: ci.mean, ...(scores.size > 1 ? { low: ci.low, high: ci.high } : {}), vsPrice: meanOf(perEvent(mine, netBrier).values()) };
  });
}

/**
 * The gap between two sources with a 95% interval. Whole events are resampled,
 * so an event with markets on both sides moves both sides together.
 */
export function compareSources(rows: readonly EvidenceObs[], a: string, b: string, resamples = 2000, seed = 42): EvidenceComparison {
  const good = rows.filter(usable);
  const [xa, xb] = [a, b].map(s => perEvent(good.filter(r => r.source === s), netBrier));
  const events: [number, number] = [xa.size, xb.size];
  if (xa.size < 2 || xb.size < 2) return { diff: meanOf(xa.values()) - meanOf(xb.values()), low: -Infinity, high: Infinity, events };
  const keys = [...new Set([...xa.keys(), ...xb.keys()])];
  const rng = mulberry32(seed);
  const diffs: number[] = [];
  while (diffs.length < resamples) {
    let [sa, na, sb, nb] = [0, 0, 0, 0];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[Math.floor(rng() * keys.length)];
      const va = xa.get(k);
      const vb = xb.get(k);
      if (va !== undefined) (sa += va), na++;
      if (vb !== undefined) (sb += vb), nb++;
    }
    if (na && nb) diffs.push(sa / na - sb / nb);
  }
  diffs.sort((x, y) => x - y);
  return { diff: meanOf(xa.values()) - meanOf(xb.values()), low: diffs[Math.floor(0.025 * resamples)], high: diffs[Math.floor(0.975 * resamples)], events };
}

/** Forecasts that belong to the experiment: made while it ran, with the tool the coin gave them. */
export function experimentRows(rows: readonly EvidenceObs[], x: SourceExperiment): EvidenceObs[] {
  return rows.filter(r => r.atMs >= x.fromMs && r.atMs < x.toMs && r.source === assignSource(x.id, r.market, x.sources));
}

/**
 * What the experiment says: `collecting`, `failed: …` (keep the default) or
 * `passed: …` (a recommendation; a person changes the setting). It is judged
 * once, on what had resolved when both sources first had enough events, so
 * looking at the report every day does not buy extra chances of a lucky pass.
 */
export function evidenceVerdict(all: readonly EvidenceObs[], x: SourceExperiment, nowMs: number, rules: EvidenceRules = DEFAULT_EVIDENCE_RULES): string {
  const rows = experimentRows(all, x).filter(r => usable(r) && r.y !== undefined && r.resolvedMs !== undefined);
  const firstSeen = x.sources.map(s => {
    const at = new Map<string, number>();
    for (const r of rows) if (r.source === s) at.set(r.event || r.market, Math.min(at.get(r.event || r.market) ?? Infinity, r.resolvedMs!));
    return [...at.values()].sort((p, q) => p - q);
  });
  const counts = x.sources.map((s, i) => `${s} ${firstSeen[i].length}`).join(', ');
  const enoughAt = Math.max(...firstSeen.map(t => t[rules.minEvents - 1] ?? Infinity));
  if (!Number.isFinite(enoughAt)) {
    const deadline = x.toMs + rules.graceDays * 86_400_000;
    return nowMs > deadline ? `failed: too few resolved events (${counts}; ${rules.minEvents} each needed). Keep the default` : `collecting: resolved events ${counts}; ${rules.minEvents} each needed`;
  }
  const [a, b] = x.sources;
  const c = compareSources(rows.filter(r => r.resolvedMs! <= enoughAt), a, b);
  const numbers = `${a} minus ${b}: ${c.diff.toFixed(4)} Brier [${c.low.toFixed(4)}, ${c.high.toFixed(4)}] on ${c.events[0]} and ${c.events[1]} events`;
  if (c.low <= 0 && c.high >= 0) return `failed: no significant difference (${numbers}). Keep the default`;
  return `passed: use ${c.high < 0 ? a : b} (${numbers})`;
}

export type EvidenceRow = { kind: 'source'; row: EvidenceSourceRow } | { kind: 'verdict'; experiment: string; text: string };

/** What the report shows: each source's record and, for an experiment, where it stands. */
export function evidenceRows(obs: EvidenceObs[], experiment: SourceExperiment | undefined, nowMs: number): EvidenceRow[] {
  const rows: EvidenceRow[] = evidenceTable(experiment ? experimentRows(obs, experiment) : obs).map(row => ({ kind: 'source', row }));
  if (experiment) rows.push({ kind: 'verdict', experiment: experiment.id, text: evidenceVerdict(obs, experiment, nowMs) });
  return rows;
}

// ─────────────────────────── rules kept by the ratchet ───────────────────────────

/** Changes to what forecasters are shown; off until a replay on held-out markets keeps them. */
export const EVIDENCE_RULES = ['speculation-filter', 'running-notes'] as const;
export type EvidenceRule = (typeof EVIDENCE_RULES)[number];
