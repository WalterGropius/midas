// Consistency before cleverness. In an event whose outcomes are mutually
// exclusive, buying NO on every outcome pays at least n − 1; if the outcomes
// are also exhaustive, buying YES on every outcome pays exactly 1. When the
// asks plus taker fees sum to less than that payout — by more than the time
// value of the capital locked until resolution — the basket is an arbitrage.
//
// This scanner looks where that is most likely to be worth finding: the events
// the sessions watch plus the busiest multi-outcome events on every venue that
// can vouch for an event's structure (`Venue.outcomeGroup`). Quotes screen an
// event for free; only candidates get their books fetched. What it finds goes
// to trade/basket.ts, which re-fetches, sizes and executes per session.
import { annualizedReturn, complementBook, planBasket, screenBaskets, type BasketKind, type BasketPlan } from '@midas/core';
import { config } from '../config';
import { logger } from '../log';
import type { Handler } from '../ledger/types';
import { basketTerms, executeBasket } from '../trade/basket';
import { ARB, strategyEnabled } from '../trade/account';
import { limiter } from '../util/async';
import { venueFor, VENUES, type Book, type OutcomeGroup, type Venue } from '../venues';

const log = logger('arb');

export interface BasketFinding {
  group: OutcomeGroup;
  kind: BasketKind;
  days: number;
  /** the basket with no account limits: how much the books would give */
  capacity: BasketPlan;
  annualized: number;
}

export interface ScanStats {
  events: number;
  screened: number;
  found: BasketFinding[];
}

/**
 * Detection only: no session, no money. Safe to run against a live venue.
 * Events in `always` skip the quote screen (listing quotes can lag the book).
 */
export async function findBaskets(venue: Venue, eventIds: string[], always = new Set<string>(), maxLegs = config.arb.maxLegs): Promise<ScanStats> {
  const stats: ScanStats = { events: 0, screened: 0, found: [] };
  if (!venue.outcomeGroup) return stats;
  const perEvent = limiter(4);
  const perBook = limiter(8);
  await Promise.all(
    eventIds.map(eventId =>
      perEvent(async () => {
        try {
          const group = await venue.outcomeGroup!(eventId);
          if (!group?.mutuallyExclusive || group.markets.length < 2 || group.markets.length > maxLegs) return;
          stats.events++;
          const screen = screenBaskets(group.markets.map(m => ({ bid: m.bestBid, ask: m.bestAsk })));
          const deep = always.has(eventId);
          const kinds: BasketKind[] = [];
          if ((deep || screen.yes) && group.exhaustive) kinds.push('yes');
          if (deep || screen.no) kinds.push('no');
          if (kinds.length === 0) return;
          stats.screened++;
          const books = new Map<string, Book>();
          await Promise.all(group.markets.map(m => perBook(async () => void books.set(m.conditionId, await venue.getBook(m, 'YES')))));
          for (const kind of kinds) {
            // a NO ask is the complement of a YES bid; the executor fetches the NO book itself
            const terms = basketTerms(group, kind, m => {
              const b = books.get(m.conditionId);
              return b && { asks: kind === 'yes' ? b.asks : complementBook(b.bids), minOrderSize: b.minOrderSize };
            });
            const capacity = planBasket({ ...terms, budgetUsd: 1e9 });
            if (capacity.sets > 0) stats.found.push({ group, kind, days: terms.days, capacity, annualized: annualizedReturn(capacity.roi, terms.days) });
          }
        } catch (err) {
          log.debug('event scan failed', { venue: venue.id, eventId, err: String(err) });
        }
      })
    )
  );
  // the best use of locked capital first
  stats.found.sort((a, b) => b.annualized - a.annualized);
  return stats;
}

const lastAlert = new Map<string, number>();

export const scanArb: Handler = async ctx => {
  const sessions = [...ctx.conn.db.session.iter()].filter(s => s.status === 'running' && strategyEnabled(s.risk.strategy, ARB));
  const byVenue = new Map<Venue, Set<string>>();
  const add = (v: Venue, id: string) => byVenue.set(v, (byVenue.get(v) ?? new Set()).add(id));
  // watched events are few: always check their books
  const watchedEvents = new Set<string>();
  for (const cid of ctx.hub.watched()) {
    const m = ctx.hub.market(cid);
    if (!m?.eventId) continue;
    add(venueFor(cid), m.eventId);
    watchedEvents.add(m.eventId);
  }
  if (config.arb.universe > 0 && sessions.length > 0) {
    for (const v of VENUES) {
      if (!v.topGroupIds) continue;
      try {
        for (const id of await v.topGroupIds(config.arb.universe)) add(v, id);
      } catch (err) {
        log.warn('universe scan failed', { venue: v.id, err: String(err) });
      }
    }
  }

  const totals = { events: 0, screened: 0, found: 0, executed: 0 };
  for (const [venue, ids] of byVenue) {
    const stats = await findBaskets(venue, [...ids], watchedEvents);
    totals.events += stats.events;
    totals.screened += stats.screened;
    totals.found += stats.found.length;
    for (const f of stats.found) {
      const key = `${f.group.venue}:${f.group.eventId}:${f.kind}`;
      if (Date.now() - (lastAlert.get(key) ?? 0) > 30 * 60_000) {
        lastAlert.set(key, Date.now());
        const c = f.capacity;
        const msg = `ARBITRAGE: ${f.kind.toUpperCase()} on all ${c.legs.length} outcomes of "${f.group.title.slice(0, 80)}" (${f.group.venue}) costs ${c.topCostPerSet.toFixed(4)} per set for a guaranteed ${c.payoutPerSet}; books hold ${c.sets.toFixed(0)} sets, +$${c.profitUsd.toFixed(2)} on $${c.costUsd.toFixed(2)} (${(100 * c.roi).toFixed(2)}%, ≈${(100 * f.annualized).toFixed(0)}%/yr over ~${f.days.toFixed(0)}d)`;
        ctx.activity({ sessionId: 0n, level: 'warn', kind: 'arb', message: msg, refId: f.group.eventId });
        await ctx.alerts.send('trade', msg);
      }
      for (const s of sessions) {
        const r = await executeBasket(ctx, s.id, f);
        if (r.verdict === 'approved') totals.executed++;
      }
    }
  }
  return { result: totals };
};
