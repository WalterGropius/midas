// Which forecaster to listen to, how far to stretch the pool, and how much of
// it to blend into the price: the three numbers between a swarm's answers and
// a trade that resolved questions can measure.
//
// Every one has a hand-set default (equal weights, slope 1.5, model weight
// 0.25). A fitted value replaces its default only after beating it on later
// questions it was not fitted on, one observation per event. Fits minimize log
// loss, tests compare Brier scores. Nothing here is asked of a model.
import { aggregateForecasts, blendWithMarket } from './aggregate';
import { clusterBootstrap } from './backtest';
import { ratchetAccept } from './evolution';
import { brier, clampProb, logit, sigmoid } from './prob';
import { mulberry32 } from './rng';
import { DEFAULT_RISK } from './risk';

// ───────────────────────────── the evidence ─────────────────────────────

/** What was true when the forecast was made and cannot be looked up later: a resolved market has no liquidity. */
export interface ForecastSnapshot {
  liquidityUsd: number;
  hoursLeft?: number;
  /** the ensemble weight each agent had, by agent id */
  weights: Record<string, number>;
}

export interface PoolMember {
  model: string;
  /** as it entered the pool: blind, uncalibrated, clamped to 0.03–0.97 */
  prob: number;
  weight: number;
}

export interface PoolCase {
  /** venue event, or the market when it has none: markets of one event settle together */
  event: string;
  atMs: number;
  members: PoolMember[];
  /** the swarm's pool as recorded, before the slope */
  pooled: number;
  /** the calibrated probability the engine blended with the price */
  fair: number;
  /** the market's price at that moment */
  market: number;
  y: number;
  /** undefined = made before snapshots were recorded */
  liquidity?: LiquidityBucket;
  time?: TimeBucket;
}

interface Stamp {
  microsSinceUnixEpoch: bigint;
}

/** The columns read, so the engine's cache and the browser's rows both fit. */
export interface PoolRows {
  samples: Iterable<{ component: string; refId: string; prob: number; state: string; outcome?: number; eventId: string; createdAt: Stamp }>;
  signals: Iterable<{ id: bigint; ref: string }>;
  forecasts: Iterable<{ signalId: bigint; agentId: bigint; probYes: number; model: string }>;
}

const POOLED = 'consensus:resolution';
const FAIR = 'fair:resolution';
const MARKET = 'market:resolution';

export type LiquidityBucket = 'thin' | 'medium' | 'deep';
export type TimeBucket = '<3d' | '3-14d' | '>=14d';

export const liquidityBucket = (usd: number): LiquidityBucket => (usd < 10_000 ? 'thin' : usd < 100_000 ? 'medium' : 'deep');
export const timeBucket = (hours: number): TimeBucket => (hours < 72 ? '<3d' : hours < 14 * 24 ? '3-14d' : '>=14d');

function readSnapshot(state: string): Partial<ForecastSnapshot> {
  try {
    const v: unknown = JSON.parse(state);
    return v && typeof v === 'object' ? (v as Partial<ForecastSnapshot>) : {};
  } catch {
    return {};
  }
}

/** Swarm forecasts on questions that have resolved, oldest first. Nothing else is evidence. */
export function poolCases(rows: PoolRows): PoolCase[] {
  type Parts = Partial<Record<'pooled' | 'fair' | 'market' | 'y' | 'atMs', number>> & { event: string; snap: Partial<ForecastSnapshot> };
  const byRef = new Map<string, Parts>();
  for (const s of rows.samples) {
    const field = s.component === POOLED ? 'pooled' : s.component === FAIR ? 'fair' : s.component === MARKET ? 'market' : undefined;
    if (!field || s.outcome === undefined) continue;
    const bar = s.refId.indexOf('|');
    const ref = s.refId.slice(0, bar);
    const e = byRef.get(ref) ?? { event: '', snap: {} };
    e[field] = s.prob;
    e.y = s.outcome;
    e.event = s.eventId || s.refId.slice(bar + 1);
    if (field === 'pooled') e.atMs = Number(s.createdAt.microsSinceUnixEpoch / 1000n);
    if (field === 'market') e.snap = readSnapshot(s.state);
    byRef.set(ref, e);
  }
  const refOf = new Map<bigint, string>();
  for (const s of rows.signals) if (byRef.has(s.ref)) refOf.set(s.id, s.ref);
  const members = new Map<string, PoolMember[]>();
  for (const f of rows.forecasts) {
    const ref = refOf.get(f.signalId);
    if (ref === undefined) continue;
    const weight = byRef.get(ref)!.snap.weights?.[f.agentId.toString()] ?? 1;
    members.set(ref, [...(members.get(ref) ?? []), { model: f.model, prob: f.probYes, weight }]);
  }
  const out: PoolCase[] = [];
  for (const [ref, e] of byRef) {
    const { pooled, fair, market, y, atMs, event, snap } = e;
    if (pooled === undefined || fair === undefined || market === undefined || y === undefined || atMs === undefined) continue;
    out.push({
      event, atMs, pooled, fair, market, y,
      members: members.get(ref) ?? [],
      liquidity: typeof snap.liquidityUsd === 'number' ? liquidityBucket(snap.liquidityUsd) : undefined,
      time: typeof snap.hoursLeft === 'number' ? timeBucket(snap.hoursLeft) : undefined,
    });
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/** Older events to fit on, newer ones to be judged on. An event is wholly on one side. */
export function splitByEvent(cases: PoolCase[], trainShare = 0.6): { train: PoolCase[]; heldOut: PoolCase[] } {
  const events = [...new Set(cases.map(c => c.event))]; // in order of first forecast
  const old = new Set(events.slice(0, Math.floor(events.length * trainShare)));
  return { train: cases.filter(c => old.has(c.event)), heldOut: cases.filter(c => !old.has(c.event)) };
}

export const eventCount = (cases: PoolCase[]): number => new Set(cases.map(c => c.event)).size;

// ───────────────────────────── fitting ─────────────────────────────

export interface LogitRow {
  x: number[];
  /** log-odds added as they are, not fitted */
  offset?: number;
  y: number;
  weight: number;
}

/**
 * Logistic regression y ~ σ(offset + β·x) with every β kept in [lower, upper]
 * and pulled toward its prior by `strength`. The loss is convex, so stepping
 * one coefficient at a time and clamping it finds the constrained optimum.
 */
export function fitLogit(rows: LogitRow[], o: { prior: number[]; lower: number; upper: number; strength?: number }): number[] {
  const strength = o.strength ?? 4;
  const beta = [...o.prior];
  const z = rows.map(r => (r.offset ?? 0) + r.x.reduce((s, x, j) => s + x * beta[j], 0));
  for (let sweep = 0; sweep < 1000; sweep++) {
    let moved = 0;
    for (let j = 0; j < beta.length; j++) {
      let g = strength * (beta[j] - o.prior[j]);
      let h = strength;
      rows.forEach((r, i) => {
        const p = sigmoid(z[i]);
        g += r.weight * (p - r.y) * r.x[j];
        // the curvature's upper bound (1/4) instead of p(1 − p): every step then lowers the loss
        h += (r.weight * r.x[j] * r.x[j]) / 4;
      });
      const next = Math.min(o.upper, Math.max(o.lower, beta[j] - g / h));
      const d = next - beta[j];
      if (d === 0) continue;
      rows.forEach((r, i) => (z[i] += d * r.x[j]));
      beta[j] = next;
      moved += Math.abs(d);
    }
    if (moved < 1e-7) break;
  }
  return beta;
}

/** Several forecasts on one event are one observation: they share its weight of 1. */
function perEvent(cases: PoolCase[]): (c: PoolCase) => number {
  const n = new Map<string, number>();
  for (const c of cases) n.set(c.event, (n.get(c.event) ?? 0) + 1);
  return c => 1 / n.get(c.event)!;
}

/** Who answered, as one key. Weights learned for one line-up say nothing about another. */
export const lineup = (models: string[]): string => [...new Set(models)].sort().join('+');

/** `google/gemini-…` and a bare `gemini-…` are one family; '' = not recorded. */
export const modelFamily = (model: string): string => (model.includes('/') ? model.slice(0, model.indexOf('/')) : model.startsWith('gemini') ? 'google' : model);

/** The vote of each model, split evenly among the members that ran on it. */
export function poolLearned(members: { model: string; prob: number }[], weights: Record<string, number>, trim: number): number {
  const seats = (model: string) => members.filter(m => m.model === model).length;
  return aggregateForecasts(
    // a member without weight must be left out: the pool reads 0 as "not given"
    members.filter(m => weights[m.model] > 0).map(m => ({ prob: m.prob, weight: weights[m.model] / seats(m.model) })),
    { trim, extremize: 1 }
  ).prob;
}

/**
 * One weight per model, summing to 1: only who to listen to is learned here.
 * How far the pool is stretched is the slope's job, and stretching twice is
 * the mistake this file exists to measure. Undefined = no model helped at all.
 */
export function fitPoolWeights(cases: PoolCase[]): Record<string, number> | undefined {
  if (cases.length === 0) return undefined;
  const models = [...new Set(cases.flatMap(c => c.members.map(m => m.model)))].sort();
  const logits = (c: PoolCase, model: string) => c.members.filter(m => m.model === model).map(m => logit(m.prob));
  const share = models.map(m => cases.reduce((s, c) => s + logits(c, m).length / c.members.length, 0) / cases.length);
  const weight = perEvent(cases);
  const rows = cases.map(c => ({
    x: models.map(m => {
      const ls = logits(c, m);
      return ls.reduce((a, b) => a + b, 0) / Math.max(1, ls.length);
    }),
    y: c.y,
    weight: weight(c),
  }));
  const beta = fitLogit(rows, { prior: share, lower: 0, upper: 5 });
  const total = beta.reduce((a, b) => a + b, 0);
  return total > 0 ? Object.fromEntries(models.map((m, i) => [m, beta[i] / total])) : undefined;
}

export const SLOPE_RANGE = { lower: 0.7, upper: 2.5 };

/** Slope on the pool's log-odds; 1 = leave it alone. No intercept: a few questions must not teach a lean. */
export function fitSlope(cases: PoolCase[]): number {
  const weight = perEvent(cases);
  return fitLogit(cases.map(c => ({ x: [logit(c.pooled)], y: c.y, weight: weight(c) })), { prior: [1], ...SLOPE_RANGE })[0];
}

/** Weight of the model against the price, in log-odds, 0–1 and not capped: a value above the default is evidence, not a permission. */
export function fitModelWeight(cases: PoolCase[]): number {
  const weight = perEvent(cases);
  return fitLogit(
    cases.map(c => ({ x: [logit(c.fair) - logit(clampProb(c.market))], offset: logit(clampProb(c.market)), y: c.y, weight: weight(c) })),
    { prior: [DEFAULT_RISK.modelTrust], lower: 0, upper: 1 }
  )[0];
}

// ───────────────────────────── testing ─────────────────────────────

type Predict = (c: PoolCase) => number;

const equalPool = (members: PoolMember[], trim: number) => aggregateForecasts(members.map(m => ({ prob: m.prob })), { trim, extremize: 1 }).prob;

const slope = (a: number): Predict => c => sigmoid(a * logit(c.pooled));
const blend = (trust: number): Predict => c => blendWithMarket(c.fair, c.market, trust);

/** Mean Brier score per event. */
function eventLosses(cases: PoolCase[], predict: Predict): { event: string; loss: number }[] {
  const by = new Map<string, { s: number; n: number }>();
  for (const c of cases) {
    const e = by.get(c.event) ?? { s: 0, n: 0 };
    e.s += brier(predict(c), c.y);
    e.n++;
    by.set(c.event, e);
  }
  return [...by].map(([event, e]) => ({ event, loss: e.s / e.n }));
}

const meanLoss = (xs: { loss: number }[]) => xs.reduce((s, x) => s + x.loss, 0) / Math.max(1, xs.length);

export interface HeldOutTest {
  events: number;
  defaultBrier: number;
  fittedBrier: number;
  /** Brier points gained per event (positive = the fitted value is better) and their 95% interval */
  gain: number;
  low: number;
  high: number;
  /** two-sided */
  pValue: number;
  /** better at 95%, judged alone */
  passed: boolean;
  /** better at 95% after counting every try of this kind */
  passedAll: boolean;
}

const RESAMPLES = 4000;

/** `tries` = how many fits of this kind have been tested, this one included. */
export function testFit(heldOut: PoolCase[], dflt: Predict, fitted: Predict, tries: number): HeldOutTest {
  const a = eventLosses(heldOut, dflt);
  const b = eventLosses(heldOut, fitted);
  const accept = (confidence: number) => ratchetAccept(a.map(x => x.loss), b.map(x => x.loss), mulberry32(42), { confidence, minN: FIT_RULES.minHeldOut, resamples: RESAMPLES });
  const alone = accept(0.975);
  const i = clusterBootstrap(a.map((x, k) => ({ cluster: x.event, value: x.loss - b[k].loss })), { resamples: RESAMPLES });
  const passed = alone.keep && i.low > 0;
  return {
    events: a.length,
    defaultBrier: meanLoss(a),
    fittedBrier: meanLoss(b),
    gain: i.mean,
    low: i.low,
    high: i.high,
    pValue: Math.min(1, 2 * Math.max(1 / RESAMPLES, Math.min(alone.pBetter, 1 - alone.pBetter))),
    passed,
    passedAll: passed && accept(1 - 0.025 / Math.max(1, tries)).keep,
  };
}

/** Resolved events before the first test, and how many of them must be held out. */
export const FIT_RULES = { minEvents: 100, minHeldOut: 40 };

/**
 * The evidence is tested at 100, 200, 400… resolved events and not in between:
 * a test repeated every day until it passes always passes in the end.
 */
export function testPoint(events: number): number {
  if (events < FIT_RULES.minEvents) return 0;
  return FIT_RULES.minEvents * 2 ** Math.floor(Math.log2(events / FIT_RULES.minEvents));
}

export type FitKind = 'pool' | 'extremize' | 'blend';

export interface FitResult {
  key: string;
  kind: FitKind;
  value: { weights?: Record<string, number>; slope?: number; trust?: number };
  /** the default it was tested against, in words */
  against: string;
  forecasts: number;
  events: number;
  testPoint: number;
  test: HeldOutTest;
  inUse: boolean;
  /** the blend weight as fitted, before the cap */
  uncapped?: number;
  /** pool weights only: the same test against the fitness-weighted pool the engine uses */
  againstToday?: HeldOutTest;
}

export const ANY_BUCKET = 'all';
/** A slope belongs to the pool it was fitted on: the one a poor pool needs would flatten a good one. */
export const slopeKey = (learned: boolean) => (learned ? 'extremize:learned-pool' : 'extremize:default-pool');
export const poolKey = (line: string) => `pool:${line}`;
export const blendKey = (bucket: string) => `blend:${bucket}`;

/** Bucket of the market weight; undefined where the value playbook does not trade or nothing was recorded. */
export function blendBucket(liquidity: LiquidityBucket | undefined, time: TimeBucket | undefined): string | undefined {
  return liquidity === undefined || time === undefined || time === '<3d' ? undefined : `${liquidity}:${time}`;
}

/** Forecasts the market weight can matter for: the value playbook trades 15–85¢, three days or more out. */
export const blendable = (c: PoolCase): boolean => c.market >= 0.15 && c.market <= 0.85 && c.time !== '<3d';

/** Everything together first, then each bucket. */
function byBucket(cases: PoolCase[], bucketsOf: (c: PoolCase) => (string | undefined)[]): Map<string, PoolCase[]> {
  const out = new Map<string, PoolCase[]>([[ANY_BUCKET, cases]]);
  for (const c of cases) {
    for (const b of bucketsOf(c)) {
      if (!b) continue;
      const g = out.get(b);
      if (g) g.push(c);
      else out.set(b, [c]);
    }
  }
  return out;
}

/** The newest line-up of two or more models, and every case it answered. */
export function mixedCases(cases: PoolCase[]): { line: string; cases: PoolCase[] } | undefined {
  const mixed = cases.filter(c => c.members.every(m => m.model !== '') && new Set(c.members.map(m => m.model)).size > 1);
  if (mixed.length === 0) return undefined;
  const line = lineup(mixed[mixed.length - 1].members.map(m => m.model));
  return { line, cases: mixed.filter(c => lineup(c.members.map(m => m.model)) === line) };
}

export interface FitOptionsAll {
  trim: number;
  /** slope the engine uses while none is fitted */
  defaultSlope: number;
  /** learned weights the engine pools with now, by pool key */
  weightsInUse: Map<string, Record<string, number>>;
  /** last test point of each key already tested */
  tested: Map<string, number>;
  /** tests of each kind made before */
  tries: Record<FitKind, number>;
}

/** Fits and tests everything that has reached a new test point. */
export function fitPooling(cases: PoolCase[], o: FitOptionsAll): FitResult[] {
  const out: FitResult[] = [];
  const due = (key: string, cs: PoolCase[]) => {
    const at = testPoint(eventCount(cs));
    return at > (o.tested.get(key) ?? 0) ? at : 0;
  };
  const result = (key: string, kind: FitKind, cs: PoolCase[], at: number, value: FitResult['value'], against: string, test: HeldOutTest): FitResult => ({
    key, kind, value, against, forecasts: cs.length, events: eventCount(cs), testPoint: at, test, inUse: test.passedAll,
  });

  const asToday: Predict = c => aggregateForecasts(c.members, { trim: o.trim, extremize: 1 }).prob;
  const mixed = mixedCases(cases);
  let inUse = mixed && o.weightsInUse.get(poolKey(mixed.line));
  if (mixed) {
    const key = poolKey(mixed.line);
    const at = due(key, mixed.cases);
    const { train, heldOut } = splitByEvent(mixed.cases);
    const weights = at ? fitPoolWeights(train) : undefined;
    if (weights) {
      const learned: Predict = c => poolLearned(c.members, weights, o.trim);
      const test = testFit(heldOut, c => equalPool(c.members, o.trim), learned, o.tries.pool + 1);
      // the engine pools with fitness weights, so beating equal weights alone would not justify a switch
      const r = result(key, 'pool', mixed.cases, at, { weights }, 'equal weights, trimmed', test);
      const againstToday = testFit(heldOut, asToday, learned, o.tries.pool + 1);
      out.push({ ...r, againstToday, inUse: r.inUse && againstToday.passedAll });
      inUse = r.inUse && againstToday.passedAll ? weights : undefined;
    }
  }

  // the slope is fitted on the pool the engine will use from now on, rebuilt for older forecasts
  const weightsNow = inUse;
  const stretched = (mixed && weightsNow ? mixed.cases : cases)
    .filter(c => c.members.length > 0)
    .map(c => ({ ...c, pooled: weightsNow ? poolLearned(c.members, weightsNow, o.trim) : asToday(c) }));
  const key = slopeKey(weightsNow !== undefined);
  const slopeAt = due(key, stretched);
  if (slopeAt) {
    const { train, heldOut } = splitByEvent(stretched);
    const a = fitSlope(train);
    out.push(result(key, 'extremize', stretched, slopeAt, { slope: a }, `slope ${o.defaultSlope}`, testFit(heldOut, slope(o.defaultSlope), slope(a), o.tries.extremize + 1)));
  }

  const usable = cases.filter(blendable);
  const ready = [...byBucket(usable, c => [blendBucket(c.liquidity, c.time)])].map(([b, cs]) => ({ key: blendKey(b), cs, at: due(blendKey(b), cs) })).filter(x => x.at > 0);
  for (const { key, cs, at } of ready) {
    const { train, heldOut } = splitByEvent(cs);
    const fitted = fitModelWeight(train);
    const trust = Math.min(DEFAULT_RISK.modelTrust, fitted);
    const test = testFit(heldOut, blend(DEFAULT_RISK.modelTrust), blend(trust), o.tries.blend + ready.length);
    out.push({ ...result(key, 'blend', cs, at, { trust }, `model weight ${DEFAULT_RISK.modelTrust}`, test), uncapped: fitted });
  }
  return out;
}

// ───────────────────────────── the table for people ─────────────────────────────

export interface PoolingRow {
  /** which question the row belongs to */
  table: 'pool' | 'slope' | 'blend';
  setting: string;
  bucket: string;
  /** held-out resolved events */
  events: number;
  brier: number;
  marketBrier: number;
  /** Brier minus the market's (negative = better than the price) */
  diff: number;
  /** 95% interval of `diff`; absent under 20 events */
  low?: number;
  high?: number;
}

/** Fewer events than this get neither a fit nor an interval in the table. */
const MIN_EVENTS = 20;

function rowsFor(table: PoolingRow['table'], cases: PoolCase[], bucketsOf: (c: PoolCase) => (string | undefined)[], settings: [string, Predict][]): PoolingRow[] {
  return [...byBucket(cases, bucketsOf)].sort(([a], [b]) => (a === ANY_BUCKET ? -1 : b === ANY_BUCKET ? 1 : a < b ? -1 : 1)).flatMap(([bucket, cs]) => {
    const market = eventLosses(cs, c => c.market);
    return settings.map(([setting, predict]) => {
      const loss = eventLosses(cs, predict);
      const i = clusterBootstrap(loss.map((x, k) => ({ cluster: x.event, value: x.loss - market[k].loss })), { resamples: 1000 });
      const enough = loss.length >= MIN_EVENTS;
      return {
        table, setting, bucket, events: loss.length, brier: meanLoss(loss), marketBrier: meanLoss(market), diff: i.mean,
        ...(enough ? { low: i.low, high: i.high } : {}),
      };
    });
  });
}

/**
 * Every setting against the market's own price on the newest 40% of resolved
 * events; whatever is fitted is fitted on the older 60%. Null and losing
 * settings stay in the table.
 */
export function poolingTable(cases: PoolCase[], o: { trim: number; defaultSlope: number }): PoolingRow[] {
  const known = cases.filter(c => c.members.length > 0 && c.members.every(m => m.model !== ''));
  if (cases.length === 0) return [];
  const out: PoolingRow[] = [];
  const byMarket = (c: PoolCase) => [c.liquidity && `${c.liquidity} book`, c.time && `${c.time} left`];

  // all arms on the same questions: those both families answered, once there are any
  const mixed = mixedCases(known);
  const pool = splitByEvent(mixed?.cases ?? known);
  const flash = (c: PoolCase) => c.members.filter(m => modelFamily(m.model) === 'google');
  const arms: [string, Predict][] = [['Flash only', c => equalPool(flash(c), o.trim)]];
  if (mixed) {
    arms.push(['+ second family, equal weights', c => equalPool(c.members, o.trim)]);
    const weights = eventCount(pool.train) >= MIN_EVENTS ? fitPoolWeights(pool.train) : undefined;
    if (weights) arms.push(['learned weights', c => poolLearned(c.members, weights, o.trim)]);
  }
  const heldOut = pool.heldOut.filter(c => flash(c).length > 0);
  if (heldOut.length) out.push(...rowsFor('pool', heldOut, byMarket, arms));

  const all = splitByEvent(cases);
  if (all.heldOut.length) {
    const settings: [string, Predict][] = [[`slope ${o.defaultSlope} (default)`, slope(o.defaultSlope)], ['extremize 1.0, slope 1.0', slope(1)], ['extremize 1.3, slope 1.0', slope(1.3)]];
    // a fitted slope undoes whatever factor came before it, so 1.0 and 1.3 with a fitted slope are one setting
    if (eventCount(all.train) >= MIN_EVENTS) settings.push(['extremize 1.0 or 1.3, slope fitted', slope(fitSlope(all.train))]);
    out.push(...rowsFor('slope', all.heldOut, () => [], settings));
  }

  const usable = splitByEvent(cases.filter(blendable));
  if (usable.heldOut.length) {
    const fitted = new Map<string, number>();
    const bucketOf = (c: PoolCase) => blendBucket(c.liquidity, c.time);
    for (const b of new Set(usable.train.map(bucketOf))) {
      const cs = usable.train.filter(c => bucketOf(c) === b);
      if (b && eventCount(cs) >= MIN_EVENTS) fitted.set(b, fitModelWeight(cs));
    }
    const settings: [string, Predict][] = [[`model weight ${DEFAULT_RISK.modelTrust}`, blend(DEFAULT_RISK.modelTrust)]];
    if (fitted.size) settings.push(['model weight fitted per bucket', c => blend(fitted.get(bucketOf(c) ?? '') ?? DEFAULT_RISK.modelTrust)(c)]);
    out.push(...rowsFor('blend', usable.heldOut, c => [bucketOf(c)], settings));
  }
  return out;
}

// ───────────────────────────── cost ─────────────────────────────

export interface SwarmCostRow {
  /** a model family, or a whole line-up */
  who: string;
  scope: 'family' | 'swarm';
  questions: number;
  usd: number;
  usdPerQuestion: number;
}

export interface SwarmCostRows {
  usage: Iterable<{ route: string; model: string; hour: Stamp; costUsd: number }>;
  signals: Iterable<{ id: bigint; layer: string; costUsd: number; createdAt: Stamp }>;
  forecasts: Iterable<{ signalId: bigint; model: string }>;
}

/**
 * What one question costs, by family (from the usage ledger, failed calls
 * included, over the days that ledger still covers) and by line-up (from the
 * cost stored with each signal: the before and after of adding a family).
 */
export function swarmCost(rows: SwarmCostRows): SwarmCostRow[] {
  const byFamily = new Map<string, number>();
  let since = Infinity;
  for (const u of rows.usage) {
    const route = u.route.split('#')[0];
    if (route !== 'swarm' && route !== 'swarm-alt') continue;
    byFamily.set(modelFamily(u.model), (byFamily.get(modelFamily(u.model)) ?? 0) + u.costUsd);
    since = Math.min(since, Number(u.hour.microsSinceUnixEpoch / 1000n));
  }
  const swarms = new Map([...rows.signals].filter(s => s.layer === 'swarm').map(s => [s.id, { atMs: Number(s.createdAt.microsSinceUnixEpoch / 1000n), usd: s.costUsd, families: new Set<string>() }]));
  for (const f of rows.forecasts) if (f.model) swarms.get(f.signalId)?.families.add(modelFamily(f.model));
  const out: SwarmCostRow[] = [];
  const add = (who: string, scope: SwarmCostRow['scope'], questions: number, usd: number) => {
    if (questions > 0) out.push({ who, scope, questions, usd, usdPerQuestion: usd / questions });
  };
  const recorded = [...swarms.values()].filter(s => s.families.size > 0);
  for (const [family, usd] of [...byFamily].sort(([a], [b]) => (a < b ? -1 : 1))) add(family, 'family', recorded.filter(s => s.atMs >= since && s.families.has(family)).length, usd);
  const lines = new Map<string, number[]>();
  for (const s of recorded) if (s.usd > 0) lines.set(lineup([...s.families]), [...(lines.get(lineup([...s.families])) ?? []), s.usd]);
  for (const [line, usds] of [...lines].sort(([a], [b]) => (a < b ? -1 : 1))) add(line, 'swarm', usds.length, usds.reduce((a, b) => a + b, 0));
  return out;
}
