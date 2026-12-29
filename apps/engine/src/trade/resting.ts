// May a live order rest on the book right now? The rule is restingGate in
// @midas/core; this module reads its three inputs from the ledger and adds the
// owner's switch. decide.ts asks before it sizes an order as a maker,
// execute() asks again before it sends one, and the reconciler keeps asking
// for as long as the order works. Anything that cannot be read is a refusal.
import { reconcileDays, restingConditions, restingGate, restingShadow, type PolicyResult, type RestingCondition, type RestingInput } from '@midas/core';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import type { Conn } from '../stdb';
import { polymarket, venueFor } from '../venues';
import { readiness } from './readiness';

const DAY_MS = 86_400_000;

/** Shadow results change by the minute at most and cost a bootstrap; readiness is kept as long. */
const SHADOW_CACHE_MS = 5 * 60_000;
const shadowCache = new WeakMap<Conn, { atMs: number; results: PolicyResult[] }>();

function shadowResults(conn: Conn, nowMs: number): PolicyResult[] {
  const hit = shadowCache.get(conn);
  if (hit && nowMs - hit.atMs < SHADOW_CACHE_MS) return hit.results;
  const events = new Map([...conn.db.market.iter()].map(m => [m.conditionId, m.eventId]));
  const results = restingShadow([...conn.db.shadowQuoteDay.iter()], conn.db.shadowQuote.iter(), id => events.get(id));
  shadowCache.set(conn, { atMs: nowMs, results });
  return results;
}

function inputs(conn: Conn, nowMs: number): RestingInput {
  return { readiness: readiness(conn), reconcile: reconcileDays(conn.db.reconcileDay.iter(), conn.db.venueFill.iter()), shadow: shadowResults(conn, nowMs), utcDay: Math.floor(nowMs / DAY_MS) };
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
