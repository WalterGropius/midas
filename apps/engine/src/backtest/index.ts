// CLI: what history already says about a strategy.
//   npm run backtest -- carry  [--markets 12000] [--from 2025-12-01] [--to 2026-12-14]
//                              [--min-volume 500] [--half-spread 0.005] [--dry]
//   npm run backtest -- premium [--from 2024-01-01] [--to 2025-12-14] [--min-volume 500] [--cache DIR] [--json FILE] [--dry]
//   npm run backtest -- reaction | value  [--from …] [--to …] [--half-spread 0.01] [--dry]
//   npm run backtest -- equity-supply [--suppliers FN,SWKS] | equity-ipo  [--from …] [--to …] [--dry]
// Prints the result and stores it as one `backtest_run` row; --dry stores no
// run. Either way the run is counted in `strategy_trial`, because every look at
// the data makes the next lucky result likelier, and judged against that count.
// It reads public market data and places no order.
import type { TrialVerdict } from '@midas/core';
import { writeFileSync } from 'node:fs';
import { equityTable, missingInputs, runEquityBacktest } from '../equities/backtest';
import { connectStdb, ensureEngineRole } from '../stdb';
import { carryTable, runCarry } from './carry';
import { premiumTable, runPremium } from './premium';
import { replayTable, runReplay } from './replay';
import { backtestFamily, countRun, saveRun, type BacktestRun } from './store';

export { measuredCarryEdge, type MeasuredEdge } from './carry';
export { marketCategory } from './history';

const DAY_MS = 86_400_000;
/** just enough to leave out markets nobody traded; a higher floor selects upsets (see NOT_RECONSTRUCTED in carry.ts) */
const DEFAULT_MIN_VOLUME = 500;

export function parseArgs(argv: string[]): { strategy: string; flags: Map<string, string> } {
  const flags = new Map<string, string>();
  let strategy = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) strategy ||= a;
    else if (a.includes('=')) flags.set(a.slice(2, a.indexOf('=')), a.slice(a.indexOf('=') + 1));
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags.set(a.slice(2), argv[++i]);
    else flags.set(a.slice(2), 'true');
  }
  return { strategy, flags };
}

function numFlag(flags: Map<string, string>, name: string): number | undefined {
  const v = flags.get(name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number, got "${v}"`);
  return n;
}

function dateFlag(flags: Map<string, string>, name: string, dflt: number): number {
  const v = flags.get(name);
  if (v === undefined) return dflt;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`--${name} must be a date, got "${v}"`);
  return t;
}

export function verdictLine(strategy: string, v: TrialVerdict): string {
  const word = (ok: boolean) => (ok ? 'pass' : 'fail');
  return `Alone at 95%: ${word(v.passedRaw)}. Against every run of ${backtestFamily(strategy)} so far: ${word(v.passedDeflated)} (p=${v.pValue.toPrecision(2)}, needs ≤ ${v.threshold.toPrecision(2)}).`;
}

async function main() {
  const { strategy, flags } = parseArgs(process.argv.slice(2));
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const toMs = dateFlag(flags, 'to', today);
  const fromMs = dateFlag(flags, 'from', toMs - 365 * DAY_MS);
  const dry = flags.has('dry');
  let run: BacktestRun;
  if (strategy === 'carry') {
    const r = await runCarry({ fromMs, toMs, markets: numFlag(flags, 'markets') ?? 12_000, minVolume: numFlag(flags, 'min-volume') ?? DEFAULT_MIN_VOLUME, halfSpread: numFlag(flags, 'half-spread') });
    console.log(carryTable(r.detail));
    run = r.run;
  } else if (strategy === 'premium') {
    const r = await runPremium({ fromMs, toMs, minVolume: numFlag(flags, 'min-volume') ?? DEFAULT_MIN_VOLUME, cacheDir: flags.get('cache') });
    console.log(premiumTable(r.detail));
    run = r.run;
    const json = flags.get('json');
    // the entries are what a price check at traded quotes starts from
    if (json) writeFileSync(json, JSON.stringify({ run, entries: r.entries.map(({ tape: _, ...e }) => e) }));
  } else if (strategy === 'reaction' || strategy === 'value') {
    const { conn } = await connectStdb();
    const r = await runReplay(conn, strategy, { fromMs, toMs, halfSpread: numFlag(flags, 'half-spread') ?? 0.01 });
    console.log(replayTable(strategy, r));
    run = r.run;
  } else if (strategy === 'equity-supply' || strategy === 'equity-ipo') {
    const suppliers = flags.get('suppliers')?.split(',').map(s => s.trim()).filter(Boolean);
    const missing = missingInputs(strategy, suppliers);
    if (missing.length) {
      console.error([`${strategy} cannot run, and nothing was stored. It needs:`, ...missing.map(m => `  - ${m}`)].join('\n'));
      process.exit(2);
    }
    // a little more than five years, because nothing is entered in the last weeks
    const r = await runEquityBacktest(strategy, { fromMs: dateFlag(flags, 'from', toMs - 5.25 * 365.25 * DAY_MS), toMs, suppliers });
    console.log(equityTable(strategy, r.detail));
    run = r.run;
  } else {
    console.error('usage: npm run backtest -- carry|premium|reaction|value|equity-supply|equity-ipo [--from DATE] [--to DATE] [--half-spread X] [--dry]');
    process.exit(1);
  }
  try {
    const stdb = await connectStdb();
    await ensureEngineRole(stdb);
    console.log(`\n${verdictLine(strategy, await countRun(stdb.conn, run, !dry))}`);
    if (!dry) console.log(`Stored as backtest_run ${await saveRun(stdb.conn, run)}`);
  } catch (err) {
    if (!dry) throw err;
    console.log(`\nNOT COUNTED: this run is missing from the trial ledger, so later results of ${strategy} will look better than they are. ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exit(0);
}

if (process.argv[1]?.endsWith('backtest/index.ts')) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
