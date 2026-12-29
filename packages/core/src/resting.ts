// When live orders may rest on the book. A resting order fills hours later, in
// pieces, and mostly when somebody better informed wants it to, so it needs
// proof a taker order does not: that the forecasts are good, that the ledger
// follows the venue's fills exactly, and that quoting pays after bad fills.
//
// The three conditions are read from the ledger and the numbers are fixed here,
// before any live record exists. Whatever is missing counts as not met.
import { summarizeShadow, type PolicyResult, type ShadowDay } from './quoting';
import { judgeTrial } from './trials';

export const RESTING_RULES = {
  /**
   * Distinct UTC days with at least one comparison since the last mismatch.
   * Two weeks see every weekday twice, weekend settlement and maintenance
   * included.
   */
  minCleanDays: 14,
  /**
   * Venue fills booked over those days. With no mismatch in n fills the 95%
   * upper bound of the mismatch rate is about 3/n: 60 fills put it at 5%.
   */
  minVenueFills: 60,
  /** a record nobody has added to for longer says nothing about today's venue */
  maxIdleDays: 7,
} as const;

/** One row of reconcile_day. */
export interface ReconcileDayRow {
  utcDay: number;
  checks: number;
  mismatches: number;
  venueFills: number;
}

export interface ReconcileRecord {
  /** distinct days with a comparison since the last mismatch */
  cleanDays: number;
  /** fills booked on those days */
  venueFills: number;
  checks: number;
  lastMismatchDay?: number;
  lastCheckDay?: number;
}

/** Sessions share one wallet, so a mismatch in any of them restarts the clock for all. */
export function reconcileRecord(rows: readonly ReconcileDayRow[]): ReconcileRecord {
  // an unreadable count is treated as a mismatch
  const bad = rows.filter(r => r.mismatches !== 0).map(r => r.utcDay);
  const lastMismatchDay = bad.length ? Math.max(...bad) : undefined;
  const clean = rows.filter(r => r.checks > 0 && !(r.utcDay <= (lastMismatchDay ?? -1)));
  const days = new Set(clean.map(r => r.utcDay));
  return {
    cleanDays: days.size,
    venueFills: clean.reduce((n, r) => n + r.venueFills, 0),
    checks: clean.reduce((n, r) => n + r.checks, 0),
    lastMismatchDay,
    lastCheckDay: days.size ? Math.max(...days) : undefined,
  };
}

const DAY_MS = 86_400_000;

/**
 * Two processes can report the same venue fill (only one books it), so the
 * count is capped by the fills that are really in the ledger.
 */
export function reconcileDays(days: Iterable<ReconcileDayRow & { key: string }>, fills: Iterable<{ sessionId: bigint; bookedAt: { microsSinceUnixEpoch: bigint } }>): ReconcileDayRow[] {
  const booked = new Map<string, number>();
  for (const f of fills) {
    const k = `${Math.floor(Number(f.bookedAt.microsSinceUnixEpoch / 1000n) / DAY_MS)}:${f.sessionId}`;
    booked.set(k, (booked.get(k) ?? 0) + 1);
  }
  return [...days].map(r => ({ utcDay: r.utcDay, checks: r.checks, mismatches: r.mismatches, venueFills: Math.min(r.venueFills, booked.get(r.key) ?? 0) }));
}

/** The shadow book as this gate reads it. Markets whose event nobody recorded count as one event: too few clusters is the safe mistake. */
export function restingShadow(days: ShadowDay[], quotes: Iterable<{ conditionId: string; eventId: string }>, eventOf: (conditionId: string) => string | undefined): PolicyResult[] {
  const events = new Map<string, string>();
  for (const q of quotes) if (q.eventId) events.set(q.conditionId, q.eventId);
  return summarizeShadow(days, id => events.get(id) || eventOf(id) || 'unknown');
}

export interface RestingInput {
  readiness?: { ready: boolean; reasons: readonly string[] };
  reconcile: readonly ReconcileDayRow[];
  /** results of the shadow book, from summarizeShadow */
  shadow: readonly PolicyResult[];
  /** today, in days since 1970 */
  utcDay: number;
}

export interface RestingCondition {
  id: 'readiness' | 'reconcile' | 'shadow';
  /** what has to be true */
  need: string;
  met: boolean;
  /** what is true now */
  state: string;
}

const dayName = (utcDay: number) => new Date(utcDay * DAY_MS).toISOString().slice(0, 10);

/** Every condition with its present state, met or not. */
export function restingConditions(x: RestingInput): RestingCondition[] {
  const R = RESTING_RULES;
  const rec = reconcileRecord(x.reconcile);
  const idle = rec.lastCheckDay === undefined ? undefined : x.utcDay - rec.lastCheckDay;
  // policies run side by side: the more there are, the likelier one looks good by luck
  const paid = x.shadow.filter(
    p => p.verdict === 'edge' && p.netPerMarketDay !== undefined && judgeTrial({ effect: p.netPerMarketDay, low: p.low, clusters: Math.min(p.events, p.days) }, 0, x.shadow.length).passedDeflated
  );
  const best = [...(paid.length ? paid : x.shadow)].sort((a, b) => b.marketDays - a.marketDays)[0];
  return [
    {
      id: 'readiness',
      need: 'the live gate is open on the paper record',
      met: x.readiness?.ready === true,
      state: x.readiness ? (x.readiness.ready ? 'open' : `closed: ${x.readiness.reasons.join('; ') || 'no reason given'}`) : 'unknown',
    },
    {
      id: 'reconcile',
      need: `${R.minCleanDays} days and ${R.minVenueFills} venue fills with no mismatch between ledger and venue`,
      met: rec.cleanDays >= R.minCleanDays && rec.venueFills >= R.minVenueFills && idle !== undefined && idle >= 0 && idle <= R.maxIdleDays,
      state:
        `${rec.cleanDays}/${R.minCleanDays} clean days, ${rec.venueFills}/${R.minVenueFills} venue fills, ${rec.checks} comparisons` +
        (rec.lastMismatchDay === undefined ? '' : `; last mismatch ${dayName(rec.lastMismatchDay)}`) +
        (idle !== undefined && idle > R.maxIdleDays ? `; nothing compared for ${idle} days` : ''),
    },
    {
      id: 'shadow',
      need: 'a quoting policy in the shadow book earns more than zero at 95% confidence, counting every policy tried',
      met: paid.length > 0,
      state: !best
        ? 'no shadow results'
        : `${best.policy}: ${best.verdict}, ${best.marketDays.toFixed(0)} market-days, ${best.events} events, ${best.days} days` +
          (best.netPerMarketDay === undefined ? '' : `, $${best.netPerMarketDay.toFixed(2)} per market-day [${best.low!.toFixed(2)}, ${best.high!.toFixed(2)}] (hypothetical)`),
    },
  ];
}

/** What still stands between a live session and a resting order. Empty means nothing does. */
export function restingGate(x: RestingInput): string[] {
  return restingConditions(x)
    .filter(c => !c.met)
    .map(c => `${c.need} (${c.state})`);
}
