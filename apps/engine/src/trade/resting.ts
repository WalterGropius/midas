// May a live order rest on the book right now? The rule is restingGate in
// @midas/core; this module reads its three inputs from the ledger and adds the
// owner's switch. decide.ts asks before it sizes an order as a maker,
// execute() asks again before it sends one, and the reconciler keeps asking
// for as long as the order works. Anything that cannot be read is a refusal.
import { restingConditions, restingGate, summarizeShadow, type PolicyResult, type ReconcileDayRow, type RestingCondition, type RestingInput } from '@midas/core';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import type { Conn } from '../stdb';
import { msFromTs } from '../util/time';
import { polymarket, venueFor } from '../venues';
import { readiness } from './readiness';

const DAY_MS = 86_400_000;

/**
 * Two processes can report the same venue fill (only one books it), so the
 * count is capped by the fills that are really in the ledger.
 */
function reconcileDays(conn: Conn): ReconcileDayRow[] {
  const booked = new Map<string, number>();
  for (const f of conn.db.venueFill.iter()) {
    const k = `${Math.floor(msFromTs(f.bookedAt) / DAY_MS)}:${f.sessionId}`;
    booked.set(k, (booked.get(k) ?? 0) + 1);
  }
  return [...conn.db.reconcileDay.iter()].map(r => ({ utcDay: r.utcDay, checks: r.checks, mismatches: r.mismatches, venueFills: Math.min(r.venueFills, booked.get(r.key) ?? 0) }));
}

/** Shadow results change by the minute at most and cost a bootstrap; readiness is kept as long. */
const SHADOW_CACHE_MS = 5 * 60_000;
const shadowCache = new WeakMap<Conn, { atMs: number; results: PolicyResult[] }>();

function shadowResults(conn: Conn, nowMs: number): PolicyResult[] {
  const hit = shadowCache.get(conn);
  if (hit && nowMs - hit.atMs < SHADOW_CACHE_MS) return hit.results;
  const events = new Map<string, string>();
  for (const m of conn.db.market.iter()) if (m.eventId) events.set(m.conditionId, m.eventId);
  for (const q of conn.db.shadowQuote.iter()) if (q.eventId) events.set(q.conditionId, q.eventId);
  // markets whose event nobody recorded count as one event: too few clusters is the safe mistake
  const results = summarizeShadow([...conn.db.shadowQuoteDay.iter()], id => events.get(id) ?? 'unknown');
  shadowCache.set(conn, { atMs: nowMs, results });
  return results;
}

function inputs(conn: Conn, nowMs: number): RestingInput {
  return { readiness: readiness(conn), reconcile: reconcileDays(conn), shadow: shadowResults(conn, nowMs), utcDay: Math.floor(nowMs / DAY_MS) };
}

export function restingState(conn: Conn, nowMs = Date.now()): RestingCondition[] {
  return restingConditions(inputs(conn, nowMs));
}

/** Why a live order on this market may not rest, or undefined when it may. */
export function restingBlock(ctx: Pick<EngineCtx, 'conn'>, conditionId: string, nowMs = Date.now()): string | undefined {
  if (!config.live.restingOrders) return 'live resting orders are off (only the owner may switch them on)';
  // elsewhere a later fill would never be read back
  if (venueFor(conditionId).id !== polymarket.id) return 'live resting orders are only reconciled on Polymarket';
  try {
    const unmet = restingGate(inputs(ctx.conn, nowMs));
    return unmet.length ? `live resting orders are not allowed yet: ${unmet.join(' · ')}` : undefined;
  } catch (err) {
    return `live resting orders: the conditions could not be read (${String((err as Error)?.message ?? err).slice(0, 120)})`;
  }
}
