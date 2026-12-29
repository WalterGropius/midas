// Turns resolved questions into the swarm's pool weights, its slope and the
// weight of the model against the price, and hands the ones that earned it to
// the live path. The statistics are @midas/core's pooling.ts; this file reads
// the ledger, writes `fitted_param`, and reads it back.
//
// A row is applied only while `inUse` is true, i.e. after it beat today's
// default out of sample. With no such row the live path behaves as if this
// file did not exist. Nothing here can raise a session's modelTrust.
import {
  ANY_BUCKET, blendBucket, blendKey, fitPooling, lineup, liquidityBucket, poolCases, poolKey, slopeKey, SLOPE_RANGE, timeBucket,
  type FitKind, type FitResult, type PoolCase,
} from '@midas/core';
import type { FittedParamInput, Market, StrategyTrialInput } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { hoursToResolution } from '../intel/common';
import type { Handler } from '../ledger/types';
import { logger } from '../log';
import type { Conn } from '../stdb';
import { safeJson } from '../util/async';

const log = logger('pooling');

// ───────────────────────────── the live path ─────────────────────────────

/** The client cache is the in-memory copy, and the table holds a dozen rows. */
function inUse(ctx: EngineCtx, key: string): FitResult['value'] | undefined {
  const row = ctx.conn.db.fittedParam.key.find(key);
  return row?.inUse ? safeJson<FitResult['value']>(row.value, {}) : undefined;
}

/** Learned weight per model for exactly this line-up, or undefined for the default pool. */
export function poolWeights(ctx: EngineCtx, models: string[]): Record<string, number> | undefined {
  const w = inUse(ctx, poolKey(lineup(models)))?.weights;
  return w && models.every(m => Number.isFinite(w[m]) && w[m] >= 0) && models.some(m => w[m] > 0) ? w : undefined;
}

export const CALIBRATOR_MIN_MARKETS = 150;

/** The slope while none has beaten it out of sample. */
export function defaultCalibrator(ctx: EngineCtx) {
  const c = ctx.conn.db.calibrator.component.find('consensus:resolution');
  // n counts resolved markets (see learn/calibrate.ts). Until there are enough
  // of them the fixed extremizing slope stays; after that the fitted slope is
  // used inside sane bounds, and never an intercept.
  return c && c.n >= CALIBRATOR_MIN_MARKETS ? { a: Math.min(2.5, Math.max(0.7, c.a)), b: 0 } : { a: config.intel.extremize, b: 0 };
}

export function consensusCalibrator(ctx: EngineCtx, learnedPool: boolean) {
  const a = inUse(ctx, slopeKey(learnedPool))?.slope;
  return a !== undefined && a >= SLOPE_RANGE.lower && a <= SLOPE_RANGE.upper ? { a, b: 0 } : defaultCalibrator(ctx);
}

/**
 * Weight of the model against the price for this market: the session's
 * modelTrust, or less where the record says less. It was fitted on swarm
 * forecasts, so a Pro verdict keeps the session's own number.
 */
export function marketTrust(ctx: EngineCtx, m: Pick<Market, 'liquidity' | 'endDate'>, layer: string, modelTrust: number): number {
  if (layer !== 'swarm') return modelTrust;
  const hours = hoursToResolution(m as Market);
  const bucket = blendBucket(liquidityBucket(m.liquidity), hours === undefined ? undefined : timeBucket(hours));
  const fitted = (bucket && inUse(ctx, blendKey(bucket))?.trust) ?? inUse(ctx, blendKey(ANY_BUCKET))?.trust;
  return typeof fitted === 'number' && fitted >= 0 ? Math.min(modelTrust, fitted) : modelTrust;
}

// ───────────────────────────── the fit ─────────────────────────────

export function casesFrom(conn: Conn): PoolCase[] {
  return poolCases({ samples: conn.db.calibrationSample.iter(), signals: conn.db.signal.iter(), forecasts: conn.db.agentForecast.iter() });
}

const FAMILY: Record<FitKind, string> = { pool: 'fit:pool', extremize: 'fit:slope', blend: 'fit:blend' };
const trialId = (r: FitResult) => `${r.key}@${r.testPoint}`;

/** Every test goes into the trial ledger, passed or not, so the next one is held to a stricter bar. */
function trialOf(r: FitResult): StrategyTrialInput {
  return {
    id: trialId(r),
    family: FAMILY[r.kind],
    variant: r.key,
    source: 'fit',
    n: r.forecasts,
    clusters: r.test.events,
    effect: r.test.gain,
    low: r.test.low,
    high: r.test.high,
    pValue: r.test.pValue,
    passedRaw: r.test.passed,
    passedDeflated: r.test.passedAll,
    detail: JSON.stringify({ value: r.value, against: r.against, unit: 'Brier points per held-out event' }),
  };
}

function paramOf(r: FitResult): FittedParamInput {
  return {
    key: r.key,
    kind: r.kind,
    value: JSON.stringify(r.value),
    n: r.forecasts,
    clusters: r.events,
    low: r.test.low,
    high: r.test.high,
    inUse: r.inUse,
    detail: JSON.stringify({ against: r.against, testPoint: r.testPoint, uncapped: r.uncapped, test: r.test, againstToday: r.againstToday }),
  };
}

export const fitPool: Handler = async ctx => {
  const params = [...ctx.conn.db.fittedParam.iter()];
  const tested = new Map(params.map(p => [p.key, Number(safeJson<{ testPoint?: number }>(p.detail, {}).testPoint ?? 0)]));
  const weightsInUse = new Map(params.filter(p => p.kind === 'pool' && p.inUse).map(p => [p.key, safeJson<FitResult['value']>(p.value, {}).weights ?? {}]));
  const trials = [...ctx.conn.db.strategyTrial.iter()];
  const tries = (kind: FitKind) => trials.filter(t => t.family === FAMILY[kind]).length;
  const fits = fitPooling(casesFrom(ctx.conn), {
    trim: config.intel.trim,
    defaultSlope: defaultCalibrator(ctx).a,
    weightsInUse,
    tested,
    tries: { pool: tries('pool'), extremize: tries('extremize'), blend: tries('blend') },
  });
  if (fits.length === 0) return { result: { fitted: [] } };
  await ctx.conn.reducers.recordStrategyTrials({ trials: fits.map(trialOf) });
  await ctx.conn.reducers.upsertFittedParams({ rows: fits.map(paramOf) });
  const fitted = fits.map(r => `${r.key} ${JSON.stringify(r.value)} ${r.inUse ? 'in use' : 'not used'}: gain ${r.test.gain.toFixed(4)} [${r.test.low.toFixed(4)}, ${r.test.high.toFixed(4)}] on ${r.test.events} held-out events`);
  log.info('fitted', { fitted: fitted.join('; ') });
  return { result: { fitted } };
};
