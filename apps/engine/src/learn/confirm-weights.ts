// Learns what each confirmation is worth from what prices did after decisions,
// and hands the result to the decision plane from memory.
//
// Every decision that weighed a candidate counts, refused ones included, or the
// sample would hold only what the gates liked. The move is measured from the
// price at the decision, not at the news: momentum is itself a move since the
// news and would otherwise be right by definition.
import { confirmStats, confirmWeightsFrom, type ConfirmRow, type ConfirmStat, type ConfirmWeights } from '@midas/core';
import type { Handler } from '../ledger/types';
import type { Conn } from '../stdb';
import { safeJson } from '../util/async';
import { msFromTs } from '../util/time';

/** horizon of `signal.realizedMid`, counted from publication (learn/score.ts) */
const MID_MS = 30 * 60_000;
/** a smaller move is no move, as in scoreReaction */
const DEADBAND = 0.005;

export function confirmRows(conn: Conn): ConfirmRow[] {
  const signals = new Map([...conn.db.signal.iter()].map(s => [s.ref, s]));
  const out: ConfirmRow[] = [];
  for (const d of conn.db.decision.iter()) {
    // '' = from before confirmations were recorded; HOLD = refused before they were looked at
    if (d.status === '' || !d.action.startsWith('BUY_')) continue;
    const sig = signals.get(d.signalRef);
    const news = sig && conn.db.newsItem.id.find(sig.newsId);
    if (!sig || !news || sig.realizedMid === undefined) continue;
    // decided after the price it would be judged by
    if (msFromTs(d.createdAt) >= msFromTs(news.publishedAt) + MID_MS) continue;
    const move = sig.probMarket + sig.realizedMid - d.marketPrice;
    out.push({
      market: d.conditionId,
      confirmations: d.confirmedBy,
      predictedDir: d.action === 'BUY_YES' ? 1 : -1,
      realizedDir: Math.abs(move) < DEADBAND ? 0 : Math.sign(move),
    });
  }
  return out;
}

export const learnConfirmWeights: Handler = async ctx => {
  const rows = confirmRows(ctx.conn);
  // every name is written, so a weight whose evidence is gone does not stay in use
  const stats = confirmStats(rows);
  await ctx.conn.reducers.upsertConfirmWeights({ rows: stats.map(s => ({ ...s, pairs: JSON.stringify(s.pairs) })) });
  return { result: { decisions: rows.length, inUse: stats.filter(s => s.inUse).map(s => s.name) } };
};

export function storedConfirmStats(conn: Conn): ConfirmStat[] {
  return [...conn.db.confirmWeight.iter()].map(r => ({ ...r, pairs: safeJson<Record<string, number>>(r.pairs, {}) }));
}

const TTL_MS = 5 * 60_000;
const cache = new WeakMap<Conn, { at: number; w: ConfirmWeights }>();

/** The weights to decide with; re-read every few minutes, since they change every few hours. */
export function confirmWeights(conn: Conn): ConfirmWeights {
  let c = cache.get(conn);
  if (!c || Date.now() - c.at >= TTL_MS) cache.set(conn, (c = { at: Date.now(), w: confirmWeightsFrom(storedConfirmStats(conn)) }));
  return c.w;
}
