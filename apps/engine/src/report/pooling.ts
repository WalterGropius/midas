// Is the second model family worth its seat, is the pool stretched too far,
// and how much weight does the model deserve against the price? Every setting
// is scored against the market's own price on questions that came after the
// ones it was fitted on, and the losing settings are printed too.
import { poolingTable, swarmCost, type PoolingRow, type SwarmCostRow } from '@midas/core';
import { config } from '../config';
import { casesFrom } from '../learn/pooling';
import type { ExtraSection } from './extra';

const signed = (x: number) => `${x < 0 ? '-' : '+'}${Math.abs(x).toFixed(4)}`;

const TABLES: [PoolingRow['table'], string][] = [
  ['pool', 'who to listen to (pool before the slope)'],
  ['slope', 'how far to stretch the pool'],
  ['blend', 'blended with the price, at 15–85¢ and three days or more out'],
];

export const poolingSection: ExtraSection<PoolingRow> = {
  id: 'pooling',
  title: 'FORECAST SETTINGS AGAINST THE MARKET PRICE (Brier, lower is better)',
  build: conn => ({
    kind: 'result',
    basis: 'swarm forecasts on resolved questions; fitted on the older 60% of events, scored on the newer 40%, one observation per event',
    rows: poolingTable(casesFrom(conn), { trim: config.intel.trim, defaultSlope: config.intel.extremize }),
  }),
  render: s =>
    TABLES.flatMap(([table, title]) => {
      const rows = s.rows.filter(r => r.table === table);
      if (rows.length === 0) return [];
      return [
        `  ${title}`,
        ...rows.map(r => {
          const interval = r.low === undefined || r.high === undefined ? 'too few events for an interval' : `[${signed(r.low)}, ${signed(r.high)}]${r.low <= 0 && r.high >= 0 ? ' no difference shown' : ''}`;
          return `    ${r.setting.padEnd(34)} ${r.bucket.padEnd(14)} ${r.brier.toFixed(4)} vs market ${r.marketBrier.toFixed(4)}  ${signed(r.diff)} ${interval}  n=${r.events}`;
        }),
      ];
    }),
};

export const swarmCostSection: ExtraSection<SwarmCostRow> = {
  id: 'swarmCost',
  title: 'COST PER QUESTION OF THE SWARM',
  build: conn => ({
    kind: 'result',
    basis: 'billed model calls; per family from the usage ledger of the last 30 days, per line-up from the cost stored with each forecast',
    rows: swarmCost({ usage: conn.db.llmUsage.iter(), signals: conn.db.signal.iter(), forecasts: conn.db.agentForecast.iter() }),
  }),
  render: s => s.rows.map(r => `  ${(r.scope === 'family' ? `${r.who} members` : `swarm of ${r.who.split('+').join(' and ')}`).padEnd(34)} $${r.usdPerQuestion.toFixed(4)} per question  ($${r.usd.toFixed(2)} on ${r.questions})`),
};
