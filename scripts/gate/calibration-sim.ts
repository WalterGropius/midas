// How often does each calibration rule of the live gate let a forecaster
// through, when we know whether the forecaster deserves it? Compares the old
// rule (raw ECE ≤ 0.05) with the one in packages/core/src/calibtest.ts on
// simulated forecasters, and prints the tables of
// docs/research/2026-12-29-calibration-gate.md. No network, no database.
//
//   node --import tsx scripts/gate/calibration-sim.ts [runs per cell, default 1000]
//
// With a file from scripts/strategy/fetch-resolved.mjs it instead asks how the
// two rules treat a real forecaster, the Polymarket price itself:
//
//   node --import tsx scripts/gate/calibration-sim.ts --real resolved.jsonl
import { readFileSync } from 'node:fs';
import {
  calibrationChecks,
  calibrationEvidence,
  DEFAULT_CALIBRATION_RULES,
  evaluateReadiness,
  expectedCalibrationError,
  logit,
  mulberry32,
  normalTail,
  sigmoid,
  utcDay,
  type CalibrationObs,
  type ForecastObs,
  type TradeObs,
} from '../../packages/core/src/index';

const DAY_MS = 86_400_000;
const rng = mulberry32(20261229);
const normal = () => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
const clip = (x: number) => Math.min(0.98, Math.max(0.02, x));
const pct = (hits: number, of: number) => `${((100 * hits) / of).toFixed(0)}%`;

const oldRule = (obs: CalibrationObs[]) => expectedCalibrationError(obs) <= 0.05;
const newRule = (obs: CalibrationObs[]) => calibrationChecks(calibrationEvidence(obs), DEFAULT_CALIBRATION_RULES).every(c => c.ok);

/** What really happens when the forecaster says p. */
const FORECASTERS: [string, (p: number) => number][] = [
  ['calibrated', p => p],
  ['slope 0.8', p => sigmoid(0.8 * logit(p))],
  ['slope 1.3', p => sigmoid(1.3 * logit(p))],
  ['3 points off', p => clip(p - 0.03)],
  ['slope 0.7', p => sigmoid(0.7 * logit(p))],
  ['wave of 8 points', p => clip(p + 0.08 * Math.sin(4 * Math.PI * p))],
  ['5 points too high', p => clip(p - 0.05)],
  ['5 points too low', p => clip(p + 0.05)],
  ['slope 0.6 (overconfident)', p => sigmoid(0.6 * logit(p))],
  ['slope 1.6 (underconfident)', p => sigmoid(1.6 * logit(p))],
  ['wave of 12 points', p => clip(p + 0.12 * Math.sin(4 * Math.PI * p))],
  ['8 points too high', p => clip(p - 0.08)],
];

/** Forecast spreads: wide (5–95%), middling (15–85%), mostly unlikely questions. */
const SPREADS = [() => 0.05 + 0.9 * rng(), () => 0.15 + 0.7 * rng(), () => sigmoid(-1 + normal())];

/** `clustered`: events of 1–5 markets whose outcomes share a common factor (correlation 0.4), else every market alone. */
function simulate(n: number, truth: (p: number) => number, forecast: () => number, clustered: boolean): CalibrationObs[] {
  const out: CalibrationObs[] = [];
  for (let e = 0; out.length < n; e++) {
    const size = clustered ? 1 + Math.floor(5 * rng()) : 1;
    const shared = normal();
    const day = Math.floor(30 * rng());
    for (let k = 0; k < size && out.length < n; k++) {
      const p = forecast();
      const z = clustered ? Math.sqrt(0.4) * shared + Math.sqrt(0.6) * normal() : normal();
      out.push({ p, y: normalTail(z) < truth(p) ? 1 : 0, market: `m${out.length}`, event: `e${e}`, day });
    }
  }
  return out;
}

function simulated(runs: number) {
  const sizes = [300, 450, 600, 1000, 2000];
  for (const clustered of [false, true]) {
    console.log(`\n${clustered ? 'Events of 1–5 markets, outcomes correlated 0.4' : 'Independent markets'}: share that passes, old → new (${runs} runs per spread, 3 spreads)\n`);
    console.log(`| Forecaster | true error | ${sizes.map(n => `n = ${n}`).join(' | ')} |`);
    console.log(`|---|---|${sizes.map(() => '---').join('|')}|`);
    for (const [name, truth] of FORECASTERS) {
      let error = 0;
      const cells = sizes.map(n => {
        let before = 0;
        let after = 0;
        error = 0;
        for (const spread of SPREADS) {
          for (let i = 0; i < runs; i++) {
            const obs = simulate(n, truth, spread, clustered);
            if (oldRule(obs)) before++;
            if (newRule(obs)) after++;
            error += obs.reduce((s, o) => s + Math.abs(o.p - truth(o.p)), 0) / n;
          }
        }
        const total = SPREADS.length * runs;
        error /= total;
        return `${pct(before, total)} → ${pct(after, total)}`;
      });
      console.log(`| ${name} | ${error.toFixed(3)} | ${cells.join(' | ')} |`);
    }
  }
}

// ──────────────── the venue's own price, as if it were a forecaster ────────────────

interface Resolved {
  id: string;
  event: string;
  endMs: number;
  closedMs: number;
  payoutYes: number;
  tape: [number, number][];
}

/** The price a week before the published end date, on markets that were still open and undecided then. */
function real(file: string) {
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Resolved).filter(r => r.tape);
  const all: CalibrationObs[] = [];
  for (const r of rows) {
    const at = r.endMs - 7 * DAY_MS;
    if (at >= r.closedMs) continue;
    const last = r.tape.filter(([t]) => t <= at).at(-1);
    if (!last || at - last[0] > DAY_MS || last[1] < 0.05 || last[1] > 0.95) continue;
    all.push({ p: last[1], y: r.payoutYes, market: r.id, event: r.event, day: utcDay(at) });
  }
  console.log(`${rows.length} resolved markets read`);
  judge('every price from 5% to 95% a week before the end', all);
  // a book nobody quotes has its midpoint at 50%: about a fifth of the sample, and not a forecast
  judge('the same without prices of 49–51%', all.filter(o => o.p < 0.49 || o.p > 0.51));
}

function judge(name: string, all: CalibrationObs[]) {
  const e = calibrationEvidence(all);
  const events = [...new Set(all.map(o => o.event))];
  console.log(`\n${name}: ${all.length} markets, ${events.length} events on ${new Set(all.map(o => o.day)).size} days`);
  console.log(`bias ${e.bias.value.toFixed(3)} [${e.bias.low.toFixed(3)}, ${e.bias.high.toFixed(3)}], slope ${e.slope.value.toFixed(2)} [${e.slope.low.toFixed(2)}, ${e.slope.high.toFixed(2)}], error beyond noise ${e.error.toFixed(3)}, raw ECE ${expectedCalibrationError(all).toFixed(3)}`);
  console.log(`whole sample: old rule ${oldRule(all) ? 'passes' : 'refuses'}, new rule ${newRule(all) ? 'passes' : 'refuses'}`);
  // whole events drawn without replacement until there are n markets
  const byEvent = new Map(events.map(k => [k, all.filter(o => o.event === k)]));
  for (const n of [300, 450, 600, 1000].filter(n => n < all.length / 1.5)) {
    let before = 0;
    let after = 0;
    const draws = 500;
    for (let i = 0; i < draws; i++) {
      const order = events.map(k => [rng(), k] as const).sort((a, b) => a[0] - b[0]);
      const obs: CalibrationObs[] = [];
      for (const [, k] of order) if (obs.length < n) obs.push(...byEvent.get(k)!);
      if (oldRule(obs)) before++;
      if (newRule(obs)) after++;
    }
    console.log(`${n} markets drawn as whole events, ${draws} draws: old rule passes ${pct(before, draws)}, new rule ${pct(after, draws)}`);
  }
}

// ──────────────── the whole gate on a seeded record (issue #75) ────────────────

/**
 * There is no real paper record yet, so this is a made-up one: a forecaster
 * with a small true edge over the price, on events whose markets share a
 * common factor. Judged as before (every market alone) and as now.
 */
function seededRecord() {
  const forecasts: ForecastObs[] = [];
  const trades: TradeObs[] = [];
  const events = 60;
  for (let e = 0; e < events; e++) {
    const shared = normal();
    const day = Math.floor(e / 3);
    const luck = 6 * normal();
    for (let k = 0; k < 10; k++) {
      const truth = 0.1 + 0.8 * rng();
      const y = normalTail(Math.sqrt(0.5) * shared + Math.sqrt(0.5) * normal()) < truth ? 1 : 0;
      const benchmark = clip(truth + 0.22 * (rng() - 0.5));
      forecasts.push({ market: `e${e}m${k}`, event: `e${e}`, day, benchmark, model: benchmark + 0.5 * (truth - benchmark), y });
      if (k < 4) trades.push({ market: `e${e}m${k}`, event: `e${e}`, day, pnlUsd: 0.9 + luck + 3 * normal(), closed: true });
    }
  }
  // every market its own event on its own day: what the gate assumed before
  const alone = <T extends { market: string }>(rows: T[]) => rows.map((r, i) => ({ ...r, event: r.market, day: i }));
  const show = (name: string, r: ReturnType<typeof evaluateReadiness>, reasons: string[]) =>
    console.log(`| ${name} | ${r.forecastEvents} / ${r.tradedEvents} | ${r.brierDiffHigh.toFixed(4)} | ${r.pnlLow.toFixed(3)} | ${reasons.length ? reasons.join('; ') : 'ready'} |`);
  console.log(`\nSeeded record: ${forecasts.length} resolved markets in ${events} events, ${trades.length} closed trades\n`);
  console.log('| Judged by | clusters (forecasts / trades) | Brier difference, 95% bound | PnL per market, 5% bound | refused because |\n|---|---|---|---|---|');
  const before = evaluateReadiness(alone(forecasts), alone(trades));
  // the old gate asked for a raw ECE of at most 0.05 instead of the calibration test
  show('market, ECE < 0.05 (before)', before, [...before.reasons.filter(x => !x.startsWith('calibration')), ...(before.ece > 0.05 ? [`ECE ${before.ece.toFixed(3)} > 0.05`] : [])]);
  const now = evaluateReadiness(forecasts, trades);
  show('widest of market, event and day (now)', now, now.reasons);
}

const [first, file] = process.argv.slice(2);
if (first === '--real') real(file);
else if (first === '--seeded') seededRecord();
else simulated(Number(first) || 1000);
