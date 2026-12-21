// $500 for 6 months, simulated with MIDAS's own sizing and risk code.
//
// No strategy has a proven edge: there is no paper record and no backtest to
// quote yet. So this is not a forecast of returns. It answers a narrower
// question — what six months cost or pay IF the forecasts are worse than the
// market price, no better than it, or somewhat better — with everything else
// taken from the code (@midas/core: fractional Kelly walked through the book,
// the per-market / gross / cash caps, the daily-loss pause, the drawdown kill
// switch) and from quotes measured on the venue.
//
//   npx tsx docs/explainer/roi-sim.ts   # rewrites the ROI block in midas-explainer.html
//
// Every input below is tagged CODE (a constant or rule in this repo),
// MEASURED (sampled from the venue, dated), DOCS (the venue's documentation,
// dated) or ASSUMPTION (nobody has measured it; it is a guess and says so).
// When `backtest_run` or the shadow book holds results, they should replace
// the ASSUMPTION inputs.
//
// Simplifications: value trades are held to a binary payoff, markets are
// independent (the event-cluster cap and the per-strategy budgets are not
// modelled), and LLM spend is reported separately because it is a fixed cost.
import { readFileSync, writeFileSync } from 'node:fs';
import {
  RISK_PRESETS,
  circuitBreaker,
  independentConfirmation,
  makeFeeFn,
  maxStakeUsd,
  mulberry32,
  sizePosition,
  type BookLevel,
  type RiskLimits,
} from '@midas/core';

interface Quote {
  mid: number;
  spread: number;
  fee: number;
  tick: number;
  minShares: number;
  depthUsd: number;
}
interface Sample {
  measuredAt: string;
  n: number;
  summary: { spread: number[]; depthUsd: number[]; feeShare: Record<string, number> };
  rows: Quote[];
}

// CODE — MIDAS_LIVE_MAX_BANKROLL_USD default, apps/engine/src/config.ts (2026-12-21)
const BANKROLL = 500;
// CODE — MIDAS_LIVE_MAX_ORDER_USD default, apps/engine/src/config.ts (2026-12-21)
const MAX_ORDER_USD = 25;
// CODE — decide.ts takes at most 20% of the depth within 2¢ of the best price (2026-12-21)
const DEPTH_SHARE = 0.2;
// CODE — strategies.ts: a reaction needs a predicted move of at least 1.5 pts (2026-12-21)
const MIN_MOVE = 0.015;
// CODE — strategies.ts: spread at most 30% of the predicted move (2026-12-21)
const MAX_SPREAD_OF_MOVE = 0.3;
// CODE — strategies.ts: a reaction is skipped once 50% of its move has happened (2026-12-21)
const MAX_MOVED = 0.5;
// CODE — strategies.ts: the exit is planned at 80% of the way to the target (2026-12-21)
const EXIT_AT = 0.8;
// CODE — decide.ts confirmations(): supervisor, swarm, analogs, System 1, momentum (2026-12-21)
const CONFIRMATIONS = [0.6, 0.5, 0.5, 0.45, 0.35];

// MEASURED — price, spread, taker fee rate, tick and depth of tradeable markets, drawn
// together per market; date and universe are in the file (measure-markets.mjs, 2026-12-21)
const SAMPLE = JSON.parse(readFileSync(new URL('./market-sample.json', import.meta.url), 'utf8')) as Sample;

// DOCS — docs.polymarket.com/trading/fees: fee = shares × rate × p × (1 − p), takers only,
// rate 0 / 0.01 / 0.05 by category (2026-12-21). The rates themselves come with the sample.
const MAKER_FEE = makeFeeFn(0);
// DOCS — docs.polymarket.com/programs/maker-rebates: standard rebates start at $200,000 of
// 30-day maker weighted volume, far beyond a $500 account (2026-12-21)
const MAKER_REBATE = 0;

// Arithmetic, not a claim: half a year
const DAYS = 182;
const PATHS = 4000;
// ASSUMPTION — trades a day that clear every gate and get filled, before capacity limits (2026-12-21)
const CANDIDATES_PER_DAY = 2.5;
// ASSUMPTION — share of them that are news reactions rather than value trades (2026-12-21)
const REACTION_SHARE = 0.55;
// ASSUMPTION — mean predicted move beyond the 1.5-pt minimum, in price (2026-12-21)
const MEAN_EXTRA_MOVE = 0.04;
// ASSUMPTION — how far price wanders around a reaction: this share of the predicted move, plus a floor (2026-12-21)
const REACTION_NOISE = { ofMove: 0.5, floor: 0.01 };
// ASSUMPTION — mean gap beyond the value hurdle, in price (2026-12-21)
const MEAN_EXTRA_GAP = 0.015;
// ASSUMPTION — swarm disagreement in log-odds, uniform over this range (2026-12-21)
const DISAGREEMENT = [0.05, 0.45] as const;
// ASSUMPTION — chance that any one line of evidence agrees with the trade (2026-12-21)
const P_CONFIRM = 0.45;
// ASSUMPTION — value holding time in days: a minimum plus an exponential mean (2026-12-21).
// The 3-day minimum is CODE (strategies.ts: at least 72 h to resolution).
const HOLD = { min: 3, mean: 15 };
// ASSUMPTION — a resting order that fills was no bargain: half a spread is earned on paper and
// lost to adverse selection. The one replay of resting quotes this project has run also netted
// about zero after its fills (CLAUDE.md, "Paper record", 2026-12).
const MAKER_SPREAD_KEPT = 0;
// ASSUMPTION — a lean LLM budget. The code's default session cap is $10/day
// (DEFAULT_INTEL.dailyLlmBudgetUsd, 2026-12-21): ten times this.
const LLM_USD_PER_DAY = 1;

interface Scenario {
  key: string;
  label: string;
  /** share of the edge the system claims that is real: 0 = forecasts add nothing, < 0 = they mislead */
  realized: number;
}

// CODE — value trades blend the forecast with the market at modelTrust 0.25 (core/risk.ts,
// 2026-12-21), so the claimed edge is 0.25 × the raw disagreement. If the weight the forecasts
// deserve is w*, the real edge is w* / 0.25 of the claim.
const MODEL_TRUST = RISK_PRESETS.balanced.modelTrust;
// ASSUMPTION — all three weights. For scale: the best published weight is 0.20 (Halawi et al.
// 2024, arXiv:2402.18563, against forecasting-platform crowds, before costs), and six of six
// frontier models lost 16–31% trading live (Prediction Arena, arXiv:2604.07355).
const SCENARIOS: Scenario[] = [
  { key: 'worse', label: 'forecasts mislead (w* = −0.10)', realized: -0.1 / MODEL_TRUST },
  { key: 'none', label: 'no edge over the price (w* = 0)', realized: 0 },
  { key: 'some', label: 'half the published best (w* = 0.10)', realized: 0.1 / MODEL_TRUST },
];

interface Position {
  stake: number;
  /** cash returned on exit, drawn when the trade opens */
  payout: number;
  exitDay: number;
  openDay: number;
}

interface PathResult {
  curve: number[];
  trades: number;
  reactionTrades: number;
  staked: number;
  edgeSum: number;
  killed: boolean;
}

function poisson(rng: () => number, lambda: number): number {
  const l = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rng();
  } while (p > l);
  return k - 1;
}

function expo(rng: () => number, mean: number): number {
  return -Math.log(1 - rng()) * mean;
}

function gauss(rng: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function simulate(rng: () => number, risk: RiskLimits, realized: number): PathResult {
  let cash = BANKROLL;
  let peak = BANKROLL;
  let positions: Position[] = [];
  let killed = false;
  let trades = 0;
  let reactionTrades = 0;
  let staked = 0;
  let edgeSum = 0;
  const curve: number[] = [BANKROLL];
  // open positions are carried at cost until they exit
  const equity = () => cash + positions.reduce((s, p) => s + p.stake, 0);

  for (let day = 1; day <= DAYS; day++) {
    const keep: Position[] = [];
    for (const p of positions) {
      if (p.exitDay > day) keep.push(p);
      else cash += p.payout;
    }
    positions = keep;
    const dayStart = equity();
    peak = Math.max(peak, dayStart);

    const n = poisson(rng, CANDIDATES_PER_DAY);
    for (let i = 0; i < n && !killed; i++) {
      const eq = equity();
      const acct = {
        equityUsd: eq,
        cashUsd: cash,
        peakEquityUsd: peak,
        dayStartEquityUsd: dayStart,
        exposureUsd: eq - cash,
        openPositions: positions.length,
        exposureInMarketUsd: 0,
      };
      const breaker = circuitBreaker(acct, risk);
      if (breaker === 'drawdown') {
        killed = true;
        break;
      }
      if (breaker === 'daily_loss' || positions.length >= risk.maxOpenPositions) break;

      const { mid, spread, fee: feeRate, tick, minShares, depthUsd } = SAMPLE.rows[Math.floor(rng() * SAMPLE.rows.length)];
      const takerFee = makeFeeFn(feeRate);
      const reaction = rng() < REACTION_SHARE;

      const picked = CONFIRMATIONS.filter(() => rng() < P_CONFIRM);
      if (picked.length < 2) continue;
      const conf = Math.max(0.25, independentConfirmation(picked));

      let entry: number;
      let pModel: number;
      let fee = takerFee;
      let settle: (shares: number) => number;
      let hold: number;
      let claimed: number;
      if (reaction) {
        const size = MIN_MOVE + expo(rng, MEAN_EXTRA_MOVE);
        if (spread > MAX_SPREAD_OF_MOVE * size) continue;
        const remaining = size * (1 - MAX_MOVED * rng());
        entry = mid + spread / 2;
        pModel = Math.min(0.99, mid + remaining);
        claimed = remaining;
        const target = entry + EXIT_AT * (pModel - spread / 2 - entry);
        // same gate as the engine: the planned exit must clear both taker fees
        if (target - entry - takerFee(1, entry) - takerFee(1, target) < risk.minEdge) continue;
        const stop = Math.max(0.01, entry - spread - 0.5 * size);
        const move = realized * remaining + (REACTION_NOISE.ofMove * size + REACTION_NOISE.floor) * gauss(rng);
        // exits sell into the bid as a taker: the round trip pays the spread and two fees
        const exitBid = clamp(mid + move - spread / 2, stop, target);
        settle = shares => Math.max(0, shares * exitBid - takerFee(shares, exitBid));
        hold = 1;
      } else {
        const disagreement = DISAGREEMENT[0] + (DISAGREEMENT[1] - DISAGREEMENT[0]) * rng();
        const hurdle = risk.minEdge + spread / 2 + takerFee(1, mid) + 1.5 * disagreement * mid * (1 - mid);
        const gap = hurdle + expo(rng, MEAN_EXTRA_GAP);
        pModel = Math.min(0.97, mid + gap);
        claimed = gap;
        const postOnly = spread >= 2 * tick - 1e-9;
        entry = postOnly ? mid - spread / 2 + tick : mid + spread / 2;
        fee = postOnly ? MAKER_FEE : takerFee;
        // what the share is really worth once the order has filled
        const worth = postOnly ? entry + MAKER_SPREAD_KEPT * (mid - entry) + MAKER_REBATE : mid;
        const win = rng() < clamp(worth + realized * gap, 0.01, 0.99);
        settle = shares => (win ? shares : 0);
        hold = HOLD.min + expo(rng, HOLD.mean);
      }

      // the sampled depth sits within 2¢ of the best price: spread it over those levels
      const asks: BookLevel[] = [0, 0.01, 0.02].map(d => ({ price: entry + d, size: depthUsd / 3 / (entry + d) }));
      const limits = maxStakeUsd(acct, risk);
      const sizing = sizePosition({
        p: pModel,
        asks,
        equityUsd: eq,
        cashUsd: cash,
        kellyMultiplier: risk.kellyFraction * conf,
        maxStakeUsd: Math.min(limits.usd, DEPTH_SHARE * depthUsd, MAX_ORDER_USD),
        minEdge: risk.minEdge,
        minShares,
        fee,
      });
      if (sizing.shares <= 0) continue;
      cash -= sizing.costUsd;
      staked += sizing.costUsd;
      edgeSum += realized * claimed * sizing.costUsd;
      trades++;
      if (reaction) reactionTrades++;
      positions.push({
        stake: sizing.costUsd,
        payout: settle(sizing.shares),
        openDay: day,
        exitDay: day + Math.max(1, Math.round(hold)),
      });
    }
    curve.push(equity());
  }
  return { curve, trades, reactionTrades, staked, edgeSum, killed };
}

function quantile(sorted: number[], q: number): number {
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

function run(preset: RiskLimits, seed: number) {
  return SCENARIOS.map((sc, k) => {
    const rng = mulberry32(seed + k * 7919);
    const paths: PathResult[] = [];
    for (let i = 0; i < PATHS; i++) paths.push(simulate(rng, preset, sc.realized));
    const step = 7;
    const days: number[] = [];
    for (let d = 0; d <= DAYS; d += step) days.push(d);
    if (days[days.length - 1] !== DAYS) days.push(DAYS);
    const bands = days.map(d => {
      const col = paths.map(p => p.curve[d]).sort((a, b) => a - b);
      return [0.1, 0.25, 0.5, 0.75, 0.9].map(q => round(quantile(col, q)));
    });
    const finals = paths.map(p => p.curve[DAYS]).sort((a, b) => a - b);
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    return {
      key: sc.key,
      label: sc.label,
      realized: sc.realized,
      // realized edge per dollar staked, in probability points
      edgePp: round((100 * mean(paths.map(p => p.edgeSum))) / Math.max(1, mean(paths.map(p => p.staked))), 2),
      reactionShare: round(mean(paths.map(p => p.reactionTrades / Math.max(1, p.trades))), 2),
      days,
      bands,
      p10: round(quantile(finals, 0.1)),
      p50: round(quantile(finals, 0.5)),
      p90: round(quantile(finals, 0.9)),
      mean: round(mean(finals)),
      pLoss: round(finals.filter(f => f < BANKROLL).length / finals.length, 3),
      pKill: round(paths.filter(p => p.killed).length / paths.length, 3),
      trades: Math.round(mean(paths.map(p => p.trades))),
      staked: Math.round(mean(paths.map(p => p.staked))),
      samples: paths.slice(0, 10).map(p => days.map(d => round(p.curve[d]))),
    };
  });
}

const scenarios = run(RISK_PRESETS.balanced, 20261221);
const data = {
  bankroll: BANKROLL,
  days: DAYS,
  paths: PATHS,
  llmUsdPerDay: LLM_USD_PER_DAY,
  llmUsd6mo: LLM_USD_PER_DAY * DAYS,
  measured: { on: SAMPLE.measuredAt.slice(0, 10), n: SAMPLE.n, ...SAMPLE.summary },
  scenarios,
};

for (const s of scenarios) {
  console.log(
    `  ${s.label.padEnd(36)} P10 $${s.p10}  P50 $${s.p50}  P90 $${s.p90}  mean $${s.mean}  P(loss) ${s.pLoss}  P(kill) ${s.pKill}  trades ${s.trades}  staked $${s.staked}`
  );
}

const file = new URL('./midas-explainer.html', import.meta.url);
const html = readFileSync(file, 'utf8');
const block = `/*ROI:BEGIN*/window.ROI=${JSON.stringify(data)};/*ROI:END*/`;
const next = html.replace(/\/\*ROI:BEGIN\*\/[\s\S]*?\/\*ROI:END\*\//, block);
if (next === html && !html.includes(block)) throw new Error('ROI markers not found in midas-explainer.html');
writeFileSync(file, next);
console.log('\nwrote ROI block into midas-explainer.html');
