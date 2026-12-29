// The one place that scores shadow candidates: trades some scanner would have
// made and wrote down with a real ask when it found them. Whatever their kind,
// they are scored once, from the venue's payout and nothing else.
//
// Candidates are mostly not in the `market` table, so the result is asked from
// Gamma by condition id. Checked live on 2026-12-29: a closed market is only
// returned with `closed=true`; `umaResolutionStatus` is `resolved` or missing
// (markets that settle themselves), and `umaResolutionStatuses` keeps the whole
// history, so a dispute stays visible after the ruling.
import type { ShadowCandidate, ShadowOutcomeInput } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import type { Handler } from '../ledger/types';
import { logger } from '../log';
import type { Conn } from '../stdb';
import { fetchJson, retry } from '../util/async';
import { fromGamma } from '../venues/polymarket';
import { isDisputed } from './structural';

const log = logger('shadow-candidates');

/** Gamma's `condition_ids` lookup, kept short enough for a URL. */
const LOOKUP = 20;

/**
 * Candidates one market's payout can score. A candidate that is several markets
 * at once (a basket, a ladder) has no such payout and is left to its scanner.
 */
export function awaitingPayout(conn: Conn): ShadowCandidate[] {
  return [...conn.db.shadowCandidate.iter()].filter(c => c.status !== 'scored' && /^0x[0-9a-f]+$/i.test(c.conditionId) && (c.outcome === 'YES' || c.outcome === 'NO'));
}

/** What one YES share paid, once the ruling is final. */
export function finalPayout(raw: Record<string, any>): { payoutYes: number; disputed: boolean } | undefined {
  const status = String(raw.umaResolutionStatus ?? '').toLowerCase();
  if (status !== '' && status !== 'resolved') return undefined;
  const payoutYes = fromGamma(raw)?.resolvedYes;
  return payoutYes === undefined ? undefined : { payoutYes, disputed: isDisputed(raw) };
}

/** Scores every candidate, of any kind, whose market has paid out. Returns how many. */
export async function resolveShadowCandidates(ctx: EngineCtx): Promise<number> {
  const waiting = awaitingPayout(ctx.conn);
  const ids = [...new Set(waiting.map(c => c.conditionId))];
  let scored = 0;
  for (let i = 0; i < ids.length; i += LOOKUP) {
    const chunk = ids.slice(i, i + LOOKUP);
    const query = chunk.map(c => `condition_ids=${encodeURIComponent(c)}`).join('&');
    const rows = await retry(() => fetchJson<Record<string, any>[]>(`${config.polymarket.gammaUrl}/markets?${query}&closed=true&limit=100`), { label: 'gamma.candidates' });
    const paid = new Map((rows ?? []).map(raw => [String(raw.conditionId), finalPayout(raw)]));
    const outcomes: ShadowOutcomeInput[] = [];
    for (const c of waiting) {
      const p = chunk.includes(c.conditionId) ? paid.get(c.conditionId) : undefined;
      if (p) outcomes.push({ key: c.key, payout: c.outcome === 'YES' ? p.payoutYes : 1 - p.payoutYes, disputed: p.disputed });
    }
    if (outcomes.length) await ctx.conn.reducers.scoreShadowCandidates({ outcomes });
    scored += outcomes.length;
  }
  if (scored) log.info('scored', { candidates: scored, waiting: waiting.length - scored });
  return scored;
}

export const scoreCandidates: Handler = async ctx => ({ result: { scored: await resolveShadowCandidates(ctx) } });
