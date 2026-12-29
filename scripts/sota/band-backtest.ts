// The pre-registered fallback-band test (scripts/sota/PREREGISTRATION.md):
// random-walk band vs empirical band on a week of Polymarket 5-minute prices.
// Reads public market data only; writes one JSON result shaped like a
// backtest_run row plus per-horizon band rows. No orders, no database.
//
//   node --import tsx scripts/sota/band-backtest.ts [out.json]
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { empiricalWalkForecast, mulberry32, pinball, randomWalkForecast } from '../../packages/core/src/index';

export const GAMMA = 'https://gamma-api.polymarket.com';
const DATA = 'https://data-api.polymarket.com';
export const STEP = 300;
const DAYS = 7;
const HORIZONS = [1, 3, 6, 12, 24];
const MIN_POINTS = 576;
const MIN_HISTORY = 288;
const CONTEXT = 512;
const ORIGIN_EVERY = 12;
const RESAMPLES = 2000;
const SEED = 11;

export async function getJson<T>(url: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`${res.status} ${url}`);
      return (await res.json()) as T;
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}

interface Page {
  data?: { timestamp?: number; price?: number | string }[];
  pagination?: { has_more?: boolean; next_cursor?: string | null };
}

export async function history(tokenId: string, start: number, end: number): Promise<{ t: number; p: number }[]> {
  const base = `${DATA}/v2/prices-history?token_id=${tokenId}&start=${start}&end=${end}&bucket_seconds=${STEP}&limit=1000`;
  const out: { t: number; p: number }[] = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const res = await getJson<Page>(cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base);
    for (const h of res.data ?? []) {
      const t = Number(h.timestamp);
      const p = Number(h.price);
      if (t > 0 && p >= 0 && p <= 1) out.push({ t, p });
    }
    cursor = res.pagination?.has_more && res.pagination.next_cursor ? String(res.pagination.next_cursor) : '';
    if (!cursor) break;
  }
  return out.sort((a, b) => a.t - b.t);
}

/** The engine's rule (intel/forecast.ts): last value per bucket, forward-filled. */
export function grid(points: { t: number; p: number }[]): { t0: number; values: number[] } {
  const t0 = Math.floor(points[0].t / STEP) * STEP;
  const end = Math.floor(points[points.length - 1].t / STEP) * STEP;
  const values: number[] = [];
  let j = 0;
  let last = points[0].p;
  for (let t = t0; t <= end; t += STEP) {
    while (j < points.length && points[j].t < t + STEP) last = points[j++].p;
    values.push(last);
  }
  return { t0, values };
}

interface Case {
  event: string;
  day: string;
  h: number;
  y: number;
  base: { q10: number; q90: number };
  cand: { q10: number; q90: number };
}

const tails = (b: { q10: number; q90: number }, y: number) => (pinball(y, b.q10, 0.1) + pinball(y, b.q90, 0.9)) / 3;
const covers = (b: { q10: number; q90: number }, y: number) => y >= b.q10 - 1e-9 && y <= b.q90 + 1e-9;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** Percentile interval of the mean, resampling whole clusters. */
function clusterInterval(values: number[], clusters: string[], seed: number): [number, number] {
  const groups = new Map<string, { s: number; n: number }>();
  values.forEach((v, i) => {
    const g = groups.get(clusters[i]) ?? { s: 0, n: 0 };
    g.s += v;
    g.n++;
    groups.set(clusters[i], g);
  });
  const gs = [...groups.values()];
  const rng = mulberry32(seed);
  const means: number[] = [];
  for (let r = 0; r < RESAMPLES; r++) {
    let s = 0;
    let n = 0;
    for (let k = 0; k < gs.length; k++) {
      const g = gs[Math.floor(rng() * gs.length)];
      s += g.s;
      n += g.n;
    }
    means.push(s / n);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(0.025 * RESAMPLES)], means[Math.ceil(0.975 * RESAMPLES) - 1]];
}

async function main() {
  const endSec = Math.floor(Date.now() / 1000 / STEP) * STEP;
  const startSec = endSec - DAYS * 86_400;
  const markets = await getJson<Record<string, any>[]>(`${GAMMA}/markets?limit=100&active=true&closed=false&order=volume24hr&ascending=false`);
  const dropped = { noToken: 0, tooShort: 0, fetchFailed: 0 };
  const cases: Case[] = [];
  let used = 0;
  const queue = [...markets];
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let m = queue.shift(); m; m = queue.shift()) {
        let token = '';
        try {
          token = String(JSON.parse(m.clobTokenIds ?? '[]')[0] ?? '');
        } catch {}
        if (!token) {
          dropped.noToken++;
          continue;
        }
        let points: { t: number; p: number }[];
        try {
          points = await history(token, startSec, endSec);
        } catch {
          dropped.fetchFailed++;
          continue;
        }
        if (points.length < MIN_POINTS) {
          dropped.tooShort++;
          continue;
        }
        used++;
        const { t0, values } = grid(points);
        const event = String(m.events?.[0]?.id ?? m.conditionId);
        for (let i = MIN_HISTORY - 1; i < values.length; i += ORIGIN_EVERY) {
          const ctx = values.slice(Math.max(0, i + 1 - CONTEXT), i + 1);
          const base = randomWalkForecast(ctx, 24);
          const cand = empiricalWalkForecast(ctx, 24);
          const day = new Date((t0 + i * STEP) * 1000).toISOString().slice(0, 10);
          for (const h of HORIZONS) {
            const y = values[i + h];
            if (y === undefined) continue;
            cases.push({ event, day, h, y, base: { q10: base.q10[h - 1], q90: base.q90[h - 1] }, cand: { q10: cand.q10[h - 1], q90: cand.q90[h - 1] } });
          }
        }
      }
    })
  );

  const diffs = cases.map(c => tails(c.cand, c.y) - tails(c.base, c.y));
  const byEvent = clusterInterval(diffs, cases.map(c => c.event), SEED);
  const byDay = clusterInterval(diffs, cases.map(c => c.day), SEED + 1);
  const low = Math.min(byEvent[0], byDay[0]);
  const high = Math.max(byEvent[1], byDay[1]);
  const summary = (cs: Case[]) => ({
    n: cs.length,
    coverageBase: mean(cs.map(c => +covers(c.base, c.y))),
    coverageCand: mean(cs.map(c => +covers(c.cand, c.y))),
    widthBase: mean(cs.map(c => c.base.q90 - c.base.q10)),
    widthCand: mean(cs.map(c => c.cand.q90 - c.cand.q10)),
    tailLossBase: mean(cs.map(c => tails(c.base, c.y))),
    tailLossCand: mean(cs.map(c => tails(c.cand, c.y))),
    diff: mean(cs.map(c => tails(c.cand, c.y) - tails(c.base, c.y))),
  });
  const pooled = summary(cases);
  const adopt = high < 0 && Math.abs(pooled.coverageCand - 0.8) <= Math.abs(pooled.coverageBase - 0.8);
  const detail = {
    preregistration: 'scripts/sota/PREREGISTRATION.md',
    baseline: 'logit-random-walk',
    candidate: 'logit-empirical-walk',
    pooled,
    primary: { diff: pooled.diff, low, high, byEvent, byDay },
    perHorizon: HORIZONS.map(h => ({ horizonMin: (h * STEP) / 60, ...summary(cases.filter(c => c.h === h)) })),
    events: new Set(cases.map(c => c.event)).size,
    days: new Set(cases.map(c => c.day)).size,
    marketsListed: markets.length,
    dropped,
    verdict: adopt ? 'adopt' : 'null',
  };
  // The shape of a backtest_run row. There is no PnL in a band test: the three
  // PnL columns stay 0 and the result lives in `detail`.
  const run = {
    id: `sota-band-${endSec}`,
    strategy: 'band:logit-empirical-walk',
    params: JSON.stringify({ stepSec: STEP, days: DAYS, horizons: HORIZONS, context: CONTEXT, originEvery: ORIGIN_EVERY, resamples: RESAMPLES, seed: SEED }),
    fromMs: startSec * 1000,
    toMs: endSec * 1000,
    trades: 0,
    markets: used,
    pnlUsd: 0,
    detail: JSON.stringify(detail),
  };
  const out = process.argv[2];
  if (out) writeFileSync(out, JSON.stringify({ ...run, params: JSON.parse(run.params), detail }, null, 2) + '\n');
  console.log(JSON.stringify({ id: run.id, markets: used, ...detail }, null, 2));
}

// adaptive-band.ts reuses the readers above
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
