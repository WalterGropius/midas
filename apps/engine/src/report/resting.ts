// What still has to happen before live orders may rest on the book.
import type { RestingCondition } from '@midas/core';
import { config } from '../config';
import { restingState } from '../trade/resting';
import type { ExtraSection } from './extra';

export const restingSection: ExtraSection<RestingCondition> = {
  id: 'resting',
  title: 'LIVE RESTING ORDERS: CONDITIONS',
  build: (conn, nowMs) => ({
    kind: 'result',
    basis: 'counted from the ledger; the shadow-book line alone rests on hypothetical fills',
    rows: restingState(conn, nowMs),
  }),
  render: s => [
    ...s.rows.map(c => `  ${c.met ? 'met    ' : 'not met'} ${c.need} — ${c.state}`),
    `  owner's switch (MIDAS_LIVE_RESTING_ORDERS): ${config.live.restingOrders ? 'on' : 'off'}`,
  ],
};
