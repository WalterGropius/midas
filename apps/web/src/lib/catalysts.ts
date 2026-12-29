// Scheduled events ahead that touch a session's markets, linked by the same
// rule that makes the engine refuse a reaction trade over one.
import { linkCatalyst } from '@midas/core';
import type { Catalyst, Market } from '@midas/stdb-bindings/types';
import { tsMs } from './format';

export interface UpcomingCatalyst {
  catalyst: Catalyst;
  startMs: number;
  /** ids of the session's markets it can move */
  conditionIds: string[];
}

/** Soonest first; events that touch none of the markets are left out. */
export function upcomingCatalysts(events: readonly Catalyst[], markets: readonly Market[], nowMs: number): UpcomingCatalyst[] {
  return events
    .map(catalyst => ({ catalyst, startMs: tsMs(catalyst.startsAt) }))
    .filter(e => e.startMs > nowMs)
    .map(e => ({ ...e, conditionIds: markets.filter(m => linkCatalyst(e.catalyst, m)).map(m => m.conditionId) }))
    .filter(e => e.conditionIds.length > 0)
    .sort((a, b) => a.startMs - b.startMs || (a.catalyst.key < b.catalyst.key ? -1 : 1));
}
