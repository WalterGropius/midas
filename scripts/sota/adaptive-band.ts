// Replays the adaptive walk (issue #80) on four weeks of real 5-minute prices:
// would the width that `scorePathBands` learns have earned the trade gate?
// Design and rules: scripts/sota/PREREG-adaptive-band.md, part A. Reads public
// market data only; no orders, no database.
//
//   node --import tsx scripts/sota/adaptive-band.ts [out.json] [end, ISO time; default now]
import { writeFileSync } from 'node:fs';
import { acceptBand, adaptScale, ADAPTIVE_BAND, ADAPTIVE_RULE, bandCovers, randomWalkForecast, scaledWalk, type AdaptiveRule, type PathForecast, type ScoredBand } from '../../packages/core/src/index';
import { GAMMA, getJson, grid, history, STEP } from './band-backtest';

const DAYS = 28;
const SCORED_DAYS = 14; // what path_band keeps
const MARKETS = 200;
const MIN_POINTS = 576;
const MIN_HISTORY = 288;
const CONTEXT = 512;
const HORIZONS = [30, 120];
const ROUND_MIN = 120; // a market is sampled again when its last sample has run its course
const SETTLE_MIN = 3; // intel/forecast.ts scores a band this long after its horizon
const MAX_AGE_STEPS = 2;
const NAIVE = 'logit-random-walk';

interface Market {
  id: string;
  event: string;
  t0: number;
  values: number[];
  /** grid steps since the price at this step was last observed */
  age: number[];
}

interface Moment {
  market: Market;
  last: number;
  walk: PathForecast;
  realized: number[]; // per horizon
}

async function load(startSec: number, endSec: number): Promise<{ markets: Market[]; listed: number; tooShort: number; failed: number }> {
  const listed: Record<string, any>[] = [];
  for (let offset = 0; offset < MARKETS; offset += 100) {
    listed.push(...(await getJson<Record<string, any>[]>(`${GAMMA}/markets?limit=100&offset=${offset}&active=true&closed=false&order=volume24hr&ascending=false`)));
  }
  const queue = [...new Map(listed.map(m => [String(m.conditionId), m])).values()];
  const total = queue.length;
  const markets: Market[] = [];
  let tooShort = 0;
  let failed = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let m = queue.shift(); m; m = queue.shift()) {
        try {
          const token = String(JSON.parse(m.clobTokenIds ?? '[]')[0] ?? '');
          const points: { t: number; p: number }[] = [];
          // the endpoint serves at most 15 days a request
          for (let a = startSec; a < endSec; a += 14 * 86_400) points.push(...(await history(token, a, Math.min(endSec, a + 14 * 86_400))));
          if (points.length < MIN_POINTS) {
            tooShort++;
            continue;
          }
          const { t0, values } = grid(points);
          const seen = new Set(points.map(p => Math.floor(p.t / STEP) * STEP));
          const age = values.map(() => 0);
          for (let i = 1; i < age.length; i++) age[i] = seen.has(t0 + i * STEP) ? 0 : age[i - 1] + 1;
          markets.push({ id: String(m.conditionId), event: String(m.events?.[0]?.id ?? m.conditionId), t0, values, age });
        } catch {
          failed++;
        }
      }
    })
  );
  return { markets, listed: total, tooShort, failed };
}

/** Every market's forecast at one moment, in a fixed order. */
function momentsAt(markets: Market[], t: number): Moment[] {
  return markets.flatMap(market => {
    const i = (t - market.t0) / STEP;
    const at = [0, ...HORIZONS.map(h => (h * 60) / STEP)].map(k => i + k);
    if (i + 1 < MIN_HISTORY || at.some(k => !(market.age[k] <= MAX_AGE_STEPS))) return [];
    const [last, ...realized] = at.map(k => market.values[k]);
    return { market, last, walk: randomWalkForecast(market.values.slice(Math.max(0, i + 1 - CONTEXT), i + 1), HORIZONS[HORIZONS.length - 1] * 60 / STEP), realized };
  });
}

/** Draws each round with the scales known then, and applies scores only once they are due. */
function replay(rounds: { t: number; moments: Moment[] }[], rule: AdaptiveRule): { rows: ScoredBand[]; path: { t: number; scales: number[] }[] } {
  const scales = HORIZONS.map(() => 1);
  let waiting: { dueMin: number; h: number; missed: boolean }[] = [];
  const rows: ScoredBand[] = [];
  const path: { t: number; scales: number[] }[] = [];
  for (const { t, moments } of rounds) {
    const nowMin = t / 60;
    for (const s of waiting) if (s.dueMin <= nowMin) scales[s.h] = adaptScale(scales[s.h], s.missed, rule);
    waiting = waiting.filter(s => s.dueMin > nowMin);
    path.push({ t, scales: [...scales] });
    for (const m of moments) {
      const wide = scaledWalk(m.walk, STEP / 60, HORIZONS.map((horizonMin, i) => ({ horizonMin, scale: scales[i] })));
      HORIZONS.forEach((horizonMin, h) => {
        const i = (horizonMin * 60) / STEP - 1;
        const base = { market: m.market.id, event: m.market.event, last: m.last, madeAtMin: nowMin, horizonMin, realized: m.realized[h], q50: m.last };
        const mine = { ...base, model: ADAPTIVE_BAND, q10: wide.q10[i], q90: wide.q90[i] };
        rows.push({ ...base, model: NAIVE, q10: m.walk.q10[i], q90: m.walk.q90[i] }, mine);
        waiting.push({ dueMin: nowMin + horizonMin + SETTLE_MIN, h, missed: !bandCovers(mine, m.realized[h]) });
      });
    }
  }
  return { rows, path };
}

async function main() {
  const endSec = Math.floor((process.argv[3] ? Date.parse(process.argv[3]) : Date.now()) / 1000 / STEP) * STEP;
  const startSec = endSec - DAYS * 86_400;
  const { markets, ...coverage } = await load(startSec, endSec);
  markets.sort((a, b) => (a.id < b.id ? -1 : 1));
  const rounds: { t: number; moments: Moment[] }[] = [];
  const round = ROUND_MIN * 60;
  for (let t = Math.ceil(startSec / round) * round; t < endSec; t += round) rounds.push({ t, moments: momentsAt(markets, t) });
  const scoredFrom = (endSec - SCORED_DAYS * 86_400) / 60;

  const run = (rule: AdaptiveRule) => {
    const { rows, path } = replay(rounds, rule);
    const summary = (rs: ScoredBand[]) => {
      const { model, naive, beats, accepted, diff, low, high, ...a } = acceptBand(rs, ADAPTIVE_BAND, NAIVE);
      return { ...a, diffPct: (100 * diff) / a.naiveLoss, lowPct: (100 * low) / a.naiveLoss, highPct: (100 * high) / a.naiveLoss };
    };
    const late = path.filter(p => p.t / 60 >= scoredFrom);
    const spread = HORIZONS.map((horizonMin, h) => {
      const xs = late.map(p => p.scales[h]).sort((a, b) => a - b);
      return { horizonMin, median: xs[xs.length >> 1], min: xs[0], max: xs[xs.length - 1], atFloor: xs.filter(x => x <= rule.min * 1.0001).length / xs.length };
    });
    const kept = rows.filter(r => r.madeAtMin >= scoredFrom);
    return { kept, report: { rule, last14days: summary(kept), scale: spread }, all28days: summary(rows) };
  };
  const primary = run(ADAPTIVE_RULE);
  const result = {
    preregistration: 'scripts/sota/PREREG-adaptive-band.md, part A',
    from: new Date(startSec * 1000).toISOString(),
    to: new Date(endSec * 1000).toISOString(),
    markets: { ...coverage, used: markets.length },
    primary: { ...primary.report, all28days: primary.all28days },
    // descriptive only: is the reducer's rate or floor a bad choice?
    others: [{ rate: 0.005 }, { rate: 0.01 }, { rate: 0.05 }, { min: 0.2 }, { min: 0.4 }].map(o => {
      const { kept, report } = run({ ...ADAPTIVE_RULE, ...o });
      const mine = kept.filter(r => r.model === ADAPTIVE_BAND).map(r => ({ ...r, model: 'other' }));
      const { diff, low, high, naiveLoss } = acceptBand([...mine, ...primary.kept], 'other', ADAPTIVE_BAND);
      return { ...report, lossAgainstPrimaryPct: [diff, low, high].map(x => (100 * x) / naiveLoss) };
    }),
  };
  const out = process.argv[2];
  if (out) writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
