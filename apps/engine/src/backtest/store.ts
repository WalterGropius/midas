// The one place the backtests touch the `backtest_run` table and count
// themselves in the trial ledger. A stored run is never revised: running again
// writes another row, and readers take the newest.
import type { BacktestRunInput, BacktestRun as Row } from '@midas/stdb-bindings/types';
import type { TrialVerdict } from '@midas/core';
import { recordTrials } from '../learn/trials';
import type { Conn } from '../stdb';
import { jsonStringify } from '../util/async';
import { input } from '../util/inputs';

export interface BacktestRun {
  strategy: string;
  params: unknown;
  fromMs: number;
  toMs: number;
  trades: number;
  markets: number;
  /** clusters the interval was resampled over: events, or entry months for equities */
  events: number;
  pnlUsd: number;
  /** 95% interval; absent when there are too few trades to give one */
  pnlLowUsd?: number;
  pnlHighUsd?: number;
  detail: unknown;
  /** what the run claims, when it is not PnL per trade */
  claim?: { effect: number; low?: number; high?: number };
}

const finite = (x: number | undefined) => (x !== undefined && Number.isFinite(x) ? x : undefined);

export async function saveRun(conn: Conn, r: BacktestRun, now = new Date()): Promise<string> {
  const id = `${r.strategy}:${now.toISOString()}`;
  await conn.reducers.recordBacktestRun({
    run: input<BacktestRunInput>({
      id,
      strategy: r.strategy,
      params: jsonStringify(r.params),
      fromMs: BigInt(Math.round(r.fromMs)),
      toMs: BigInt(Math.round(r.toMs)),
      trades: r.trades,
      markets: r.markets,
      events: r.events,
      pnlUsd: r.pnlUsd,
      pnlLowUsd: finite(r.pnlLowUsd),
      pnlHighUsd: finite(r.pnlHighUsd),
      detail: jsonStringify(r.detail),
    }),
  });
  return id;
}

/** Every backtest of a strategy answers one question, whatever its flags. */
export const backtestFamily = (strategy: string) => `backtest:${strategy}`;

/**
 * Counts a run in the trial ledger, stored or not: a run that only printed
 * was still a look at the data. Call it before saveRun.
 */
export async function countRun(conn: Conn, r: BacktestRun, stored: boolean, now = new Date()): Promise<TrialVerdict> {
  const perTrade = (x: number | undefined) => (x === undefined || r.trades === 0 ? undefined : x / r.trades);
  const claim = r.claim ?? { effect: perTrade(r.pnlUsd) ?? 0, low: perTrade(r.pnlLowUsd), high: perTrade(r.pnlHighUsd) };
  const legacy = [...conn.db.backtestRun.iter()].filter(x => x.strategy === r.strategy);
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const [verdict] = await recordTrials(
    conn,
    backtestFamily(r.strategy),
    'backtest',
    [{ ...claim, variant: `${day(r.fromMs)} to ${day(r.toMs)}${stored ? '' : ', dry run'}`, n: r.trades, clusters: r.events, detail: { stored, params: r.params } }],
    { legacy, now }
  );
  return verdict;
}

/** Newest run of a strategy. */
export function latestRun(conn: Conn, strategy: string): Row | undefined {
  let best: Row | undefined;
  for (const r of conn.db.backtestRun.iter()) {
    if (r.strategy === strategy && (!best || r.createdAt.microsSinceUnixEpoch > best.createdAt.microsSinceUnixEpoch)) best = r;
  }
  return best;
}
