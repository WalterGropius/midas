import { RISK_PRESETS, mulberry32 } from '../../../packages/core/src/index.ts';
import { OPTS, LOG, simulate, SCENARIOS, DAYS } from './sim-mod.ts';

const SEED = 20261221;
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / Math.max(1, x.length);
const sd = (x: number[]) => {
  const m = mean(x);
  return Math.sqrt(mean(x.map(v => (v - m) ** 2)));
};
const wilson = (k: number, n: number) => {
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [c - h, c + h];
};
// independent check: i.i.d. walk with the sim's own per-trade mean/sd, kill at 15% from the high-water mark
function walk(mu: number, sg: number, n: number, runs: number, rng: () => number) {
  let k = 0;
  for (let r = 0; r < runs; r++) {
    let e = 1;
    let pk = 1;
    for (let i = 0; i < n; i++) {
      const g = Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
      e *= 1 + mu + sg * g;
      pk = Math.max(pk, e);
      if ((pk - e) / pk >= 0.15) {
        k++;
        break;
      }
    }
  }
  return k / runs;
}
function variant(name: string, cap: number, cpd: number, paths: number, hold = 15) {
  OPTS.hold = hold;
  OPTS.cap = cap;
  OPTS.cpd = cpd;
  console.log(`\n== ${name} (strategy cap ${cap}, candidates/day ${cpd}, ${paths} paths, seed ${SEED}) ==`);
  SCENARIOS.forEach((sc, k) => {
    for (const a of Object.values(LOG)) a.length = 0;
    const rng = mulberry32(SEED + k * 7919);
    let kills = 0;
    let trades = 0;
    const finals: number[] = [];
    for (let i = 0; i < paths; i++) {
      const p = simulate(rng, RISK_PRESETS.balanced, sc.realized);
      if (p.killed) kills++;
      trades += p.trades;
      finals.push(p.curve[DAYS]);
    }
    finals.sort((a, b) => a - b);
    const [lo, hi] = wilson(kills, paths);
    const mu = mean(LOG.pnlFrac);
    const sg = sd(LOG.pnlFrac);
    const n = trades / paths;
    const kd = [...LOG.killDay].sort((a, b) => a - b);
    // zero-drift closed form for a Brownian drawdown reaching d: 1 - (4/pi) exp(-pi^2 s^2 n / (8 d^2))
    const bm = 1 - (4 / Math.PI) * Math.exp((-(Math.PI ** 2) * sg * sg * n) / (8 * 0.15 ** 2));
    let maxStake = 0;
    for (const v of LOG.stakeFrac) if (v > maxStake) maxStake = v;
    console.log(
      `${sc.key.padEnd(6)} P(kill) ${((100 * kills) / paths).toFixed(1)}% [${(100 * lo).toFixed(1)}, ${(100 * hi).toFixed(1)}]  median $${finals[Math.floor(paths / 2)].toFixed(0)}  trades/path ${n.toFixed(0)}  value share ${mean(LOG.value).toFixed(2)}  stake/equity mean ${(100 * mean(LOG.stakeFrac)).toFixed(2)}% max ${(100 * maxStake).toFixed(2)}%  per-trade pnl/equity mean ${(100 * mu).toFixed(3)}% sd ${(100 * sg).toFixed(2)}%  median kill day ${kd[Math.floor(kd.length / 2)] ?? '-'}  | iid-walk(n) ${(100 * walk(mu, sg, Math.round(n), 4000, mulberry32(1))).toFixed(1)}%  BM0 ${(100 * bm).toFixed(1)}%`
    );
  });
}
variant('A as merged', Infinity, 2.5, 4000);
variant('B + DEFAULT_STRATEGY_CAPS 20% per strategy', 0.2, 2.5, 4000);
variant('C sensitivity: 1 candidate/day', Infinity, 1, 4000);
variant('D sensitivity: 0.5 candidates/day + caps', 0.2, 0.5, 4000);
variant('E sensitivity: value hold mean 60 d + caps (open positions stay at cost, so this is a floor)', 0.2, 2.5, 4000, 60);
