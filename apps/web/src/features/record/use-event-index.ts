'use client';

import { useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { eventIndex, type EventOf } from './data';

/**
 * Market → event for rows written before they carried an event. Market rows
 * change with every quote and event ids never do, so the index keeps its
 * identity until an id changes; the bootstraps that depend on it are slow.
 */
export function useEventIndex(): { eventOf: EventOf; ready: boolean } {
  const [markets, ready] = useTable(tables.market);
  const ids = JSON.stringify(markets.filter(m => m.eventId).map(m => [m.conditionId, m.eventId]).sort());
  const eventOf = useMemo(() => eventIndex((JSON.parse(ids) as [string, string][]).map(([conditionId, eventId]) => ({ conditionId, eventId }))), [ids]);
  return { eventOf, ready };
}
