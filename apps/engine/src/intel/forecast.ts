// Price-path forecasts, their bands, and whether the bands were any good.
//
// TimesFM on Modal is slow to wake and may be down, so nothing on the trade
// path ever talks to it: this background task asks for every watched market in
// one batch, stores the answer, and the decision layer reads what is stored.
//
// The band is what matters: it is the noise a predicted move has to stand out
// from (`noiseHalfWidth` in trade/decide.ts). Two are made each time, the
// model's and a random walk's from recent realized volatility, and samples of
// both are kept in `path_band` and scored once against the price that followed.
// The stored forecast carries the random walk's band until the model has
// beaten it out of sample. The model's path is drawn either way.
//
// MIDAS_BAND_HYBRID=1 (off by default) makes the candidate the model's width
// around the last price instead of the model's own band: a pre-registered test
// (modal/eval/PREREG-leads.md) found the model loses on its median, not its
// width. The flag only changes which band is sampled and scored as the
// candidate; it still has to beat the random walk in `path_band` to set the gate.
import { bandRecord, compareBands, logit, overlayShock, randomWalkForecast, sigmoid, type BandComparison, type ScoredBand } from '@midas/core';
import type { PathBandInput } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import type { Conn } from '../stdb';
import { fetchJson } from '../util/async';
import { msFromTs, tsFromMs } from '../util/time';
import type { Handler } from '../ledger/types';

const log = logger('forecast');

/** the baseline's own name in `path_band` and `path_forecast` */
export const NAIVE = 'logit-random-walk';
/** the hybrid's name in `path_band`: the model's width, the last price as its median */
export const centredName = (model: string) => `${model}, centred`;
/** markets per request; the service takes up to 1,024 and runs them through the GPU together */
const BATCH = 512;

interface Series {
  id: string;
  values: number[];
  step_sec: number;
}

interface ModalForecast {
  id: string;
  point: number[];
  q10: number[];
  q50?: number[];
  q90: number[];
  model: string;
}

/** Resample 1-minute closes to a `stepSec` grid (last value per bucket, forward-filled). */
function resample(bars: { tsMs: number; close: number }[], stepSec: number, maxPoints: number): number[] {
  if (bars.length === 0) return [];
  const step = stepSec * 1000;
  const start = Math.floor(bars[0].tsMs / step) * step;
  const end = Math.floor(bars[bars.length - 1].tsMs / step) * step;
  const out: number[] = [];
  let j = 0;
  let last = bars[0].close;
  for (let t = start; t <= end; t += step) {
    while (j < bars.length && bars[j].tsMs < t + step) last = bars[j++].close;
    out.push(last);
  }
  return out.slice(-maxPoints);
}

interface Band {
  q10: number[];
  q90: number[];
}

/** The model's band moved, in log-odds, so that its median sits on the last price. */
export function centredBand(f: { q10: number[]; q50?: number[]; point: number[]; q90: number[] }, last: number): Band {
  const mid = f.q50 ?? f.point;
  const shift = (q: number[]) => q.map((x, i) => sigmoid(logit(x) - logit(mid[i]) + logit(last)));
  return { q10: shift(f.q10), q90: shift(f.q90) };
}

/** Bands are scored at a quarter of the horizon and at its end. */
function sampleSteps(horizon: number): number[] {
  return [...new Set([Math.max(1, Math.round(horizon / 4)), horizon])];
}

/** Waits this long past a horizon, so the bar that settles it has been written. */
const SETTLE_MS = 3 * 60_000;
/** a price older than this at the horizon is a hole in the tape, not a price */
const MAX_GAP_MS = 10 * 60_000;

/**
 * The price when a band's horizon passed: the last bar before it. A decided
 * market often loses one side of its book, and with it its price, hours before
 * it closes; leaving those out would hide exactly the large moves, so where a
 * tape simply ends the outcome is the price. A band whose moment fell into a
 * hole in our own data is left unscored.
 */
export function realizedAt(bars: { tsMs: number; close: number }[], dueMs: number, outcomeYes?: number): number | undefined {
  let last: { tsMs: number; close: number } | undefined;
  let after = false;
  for (const b of bars) {
    // a bar is stamped with the minute it opened and closes a minute later
    if (b.tsMs + 60_000 <= dueMs) last = b;
    else after = true;
  }
  if (last && dueMs - (last.tsMs + 60_000) <= MAX_GAP_MS) return last.close;
  return !after && last && outcomeYes !== undefined ? outcomeYes : undefined;
}

/** Scores every stored band whose horizon has passed. The reducer writes each score once. */
export async function scoreBands(ctx: Pick<EngineCtx, 'conn' | 'hub'>, nowMs = Date.now()): Promise<number> {
  const due = [...ctx.conn.db.pathBand.iter()].filter(b => b.scoredAt === undefined && (b.madeAtMin + b.horizonMin) * 60_000 + SETTLE_MS <= nowMs);
  if (due.length === 0) return 0;
  const tapes = new Map([...new Set([...due.map(b => b.conditionId), ...ctx.hub.watched()])].map(id => [id, ctx.hub.bars1m(id)]));
  // a tape that ends because this engine was off says nothing about the market
  const wasListening = (ms: number) => [...tapes.values()].some(bars => bars.some(b => b.tsMs <= ms && ms - b.tsMs <= MAX_GAP_MS));
  const scores: { key: string; realized: number }[] = [];
  for (const b of due) {
    const dueMs = (b.madeAtMin + b.horizonMin) * 60_000;
    const m = ctx.hub.market(b.conditionId);
    const outcome = m?.resolved && wasListening(dueMs) ? m.outcomeYes : undefined;
    const realized = realizedAt(tapes.get(b.conditionId) ?? [], dueMs, outcome);
    if (realized !== undefined) scores.push({ key: b.key, realized });
  }
  if (scores.length) await ctx.conn.reducers.scorePathBands({ scores });
  return scores.length;
}

export interface BandReport {
  /** what the trade gate reads: the model's band, or the random walk's until the model beats it */
  gateBand: string;
  naive: ReturnType<typeof bandRecord>;
  models: BandComparison[];
}

/** How the stored bands have done, and which one the gate uses for `model`. */
export function bandReport(conn: Conn, model?: string): BandReport {
  const rows: ScoredBand[] = [];
  for (const b of conn.db.pathBand.iter()) {
    if (b.realized !== undefined) rows.push({ market: b.conditionId, madeAtMin: b.madeAtMin, horizonMin: b.horizonMin, model: b.model, q10: b.q10, q50: b.q50, q90: b.q90, realized: b.realized });
  }
  const models = [...new Set(rows.map(r => r.model))].filter(m => m !== NAIVE).map(m => compareBands(rows, m, NAIVE));
  return { gateBand: model && models.find(m => m.model === model)?.beats ? model : NAIVE, naive: bandRecord(rows, NAIVE), models };
}

async function askModel(series: Series[], horizon: number): Promise<Map<string, ModalForecast>> {
  const out = new Map<string, ModalForecast>();
  if (!config.modal.url) return out;
  try {
    for (let i = 0; i < series.length; i += BATCH) {
      const res = await fetchJson<{ forecasts: ModalForecast[] }>(`${config.modal.url.replace(/\/+$/, '')}/forecast`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.modal.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ series: series.slice(i, i + BATCH), horizon, quantiles: [0.1, 0.5, 0.9], space: 'logit' }),
        // the GPU container sleeps between calls; nothing waits for this task, so wait out a cold start
        timeoutMs: Math.max(config.modal.timeoutMs, 120_000),
      });
      // the service answers short series with its own random walk: that is not the model speaking
      for (const f of res.forecasts ?? []) if (f.model !== NAIVE) out.set(f.id, f);
    }
  } catch (err) {
    log.warn('TimesFM service failed; using local fallback', { err: String(err) });
  }
  return out;
}

export const forecastPaths: Handler = async ctx => {
  // first, so a service that hangs cannot hold up the record
  const scored = await scoreBands(ctx);
  const stepSec = config.loops.forecastStepSec;
  const horizon = config.loops.forecastHorizonSteps;
  const series: Series[] = [];
  for (const cid of ctx.hub.watched()) {
    const m = ctx.hub.market(cid);
    if (!m || !m.active) continue;
    const values = resample(ctx.hub.bars1m(cid, Date.now() - 2 * 86_400_000), stepSec, 512);
    if (values.length >= 16) series.push({ id: cid, values, step_sec: stepSec });
  }
  if (series.length === 0) return { result: { scored, skipped: 'no market has enough history' } };

  // the moment the forecast speaks from is when its data ended, not when a cold model answered
  const madeAtMs = Date.now();
  const byId = await askModel(series, horizon);
  const model = [...byId.values()][0]?.model;
  const hybrid = config.modal.bandHybrid;
  const candidate = model && hybrid ? centredName(model) : model;
  const report = bandReport(ctx.conn, candidate);

  const lastSample = new Map<string, number>();
  for (const b of ctx.conn.db.pathBand.iter()) lastSample.set(b.conditionId, Math.max(lastSample.get(b.conditionId) ?? 0, b.madeAtMin));
  const madeAtMin = Math.floor(madeAtMs / 60_000);
  const fullMin = Math.round((horizon * stepSec) / 60);
  const bands: PathBandInput[] = [];

  for (const s of series) {
    const f = byId.get(s.id);
    const rw = randomWalkForecast(s.values, horizon);
    const last = s.values[s.values.length - 1];
    const own: Band | undefined = f && hybrid ? centredBand(f, last) : f;
    // a new sample starts when the previous one has run its course, so scored windows never overlap
    if (madeAtMin - (lastSample.get(s.id) ?? 0) >= fullMin) {
      for (const step of sampleSteps(horizon)) {
        const horizonMin = Math.round((step * stepSec) / 60);
        const i = step - 1;
        const add = (name: string, q10: number, q50: number, q90: number) => {
          const [a, b, c] = [q10, q50, q90].map(clampUnit).sort((x, y) => x - y);
          if (horizonMin > 0 && [a, b, c].every(Number.isFinite)) bands.push({ conditionId: s.id, madeAtMin, horizonMin, model: name, q10: a, q50: b, q90: c, priceAtMade: last });
        };
        add(NAIVE, rw.q10[i], rw.point[i], rw.q90[i]);
        if (f) add(f.model, f.q10[i], (f.q50 ?? f.point)[i], f.q90[i]);
        if (f && own && hybrid) add(centredName(f.model), own.q10[i], last, own.q90[i]);
      }
    }
    let point = f?.point ?? rw.point;
    let adjusted = false;
    // overlay the unabsorbed part of fresh news shocks
    for (const sig of ctx.conn.db.signal.conditionId.filter(s.id)) {
      const news = ctx.conn.db.newsItem.id.find(sig.newsId);
      if (!news || sig.layer === 'reflex') continue;
      const elapsedMin = (Date.now() - msFromTs(news.publishedAt)) / 60_000;
      if (elapsedMin > 4 * sig.halfLifeMin + 30) continue;
      point = overlayShock(point, stepSec, sig.expectedDelta, sig.halfLifeMin, elapsedMin);
      adjusted = true;
    }
    // TimesFM answers a history without a single change with q10 = q90. A band without width
    // would switch the noise gate off for exactly the markets nobody is trading, so it never
    // reaches the gate, whatever the model has earned elsewhere.
    const earned = f !== undefined && own !== undefined && report.gateBand === candidate && hasWidth(own);
    const band: Band = earned ? own : rw;
    await ctx.conn.reducers.insertPathForecast({
      forecast: {
        conditionId: s.id,
        baseTs: tsFromMs(madeAtMs),
        stepSec,
        lastPrice: last,
        point,
        q10: band.q10,
        q90: band.q90,
        model: f && !earned ? `${f.model}, band ${NAIVE}` : f && hybrid ? `${f.model}, band centred` : (f?.model ?? NAIVE),
        newsAdjusted: adjusted,
      },
    });
  }
  // a horizon can pass while a cold model wakes up; the reducer refuses a band that is already history
  const live = bands.filter(b => (b.madeAtMin + b.horizonMin) * 60_000 > Date.now() + 60_000);
  if (live.length) await ctx.conn.reducers.insertPathBands({ bands: live });

  const versus = report.models.find(m => m.model === candidate);
  if (versus) {
    log.info('bands', {
      gate: report.gateBand,
      model: versus.model,
      n: versus.n,
      coverage: versus.coverage.toFixed(3),
      naiveCoverage: versus.naiveCoverage.toFixed(3),
      lossDiff: `${versus.diff.toExponential(2)} [${versus.low.toExponential(2)}, ${versus.high.toExponential(2)}]`,
      beats: versus.beats,
    });
  }
  return { result: { written: series.length, scored, sampled: live.length, model: model ?? NAIVE, gateBand: report.gateBand, bands: versus ?? report.naive } };
};

/** every step of the band is wider than nothing */
export const hasWidth = (b: Band) => b.q10.length > 0 && b.q10.length === b.q90.length && b.q10.every((lo, i) => b.q90[i] - lo > 1e-9);

function clampUnit(x: number): number {
  return Math.min(1, Math.max(0, x));
}
