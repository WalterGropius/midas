// The one place the backtests touch the `backtest_run` table. A stored run is
// never revised: running again writes another row, and readers take the newest.
import type { BacktestRunInput, BacktestRun as Row } from '@midas/stdb-bindings/types';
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
  /** distinct events behind the trades */
  events?: number;
  pnlUsd: number;
  /** 95% interval; absent when there are too few trades to give one */
  pnlLowUsd?: number;
  pnlHighUsd?: number;
  detail: unknown;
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

/** Newest run of a strategy. */
export function latestRun(conn: Conn, strategy: string): Row | undefined {
  let best: Row | undefined;
  for (const r of conn.db.backtestRun.iter()) {
    if (r.strategy === strategy && (!best || r.createdAt.microsSinceUnixEpoch > best.createdAt.microsSinceUnixEpoch)) best = r;
  }
  return best;
}
