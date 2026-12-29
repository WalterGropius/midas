// Three questions asked once each, with the rule that answers them fixed before
// the first observation: can the carry reflex spot a false favourite, do
// structural violations pay for being hunted, do listed options know more than
// crypto threshold markets. The rows and verdicts come from @midas/core.
import { carryVerifyReport, optionsReport, violationReport, type CarryVerifyReport, type OptionsReport, type ViolationReport } from '@midas/core';
import { OPTIONS } from '../intel/forecast';
import { optionsSummaries } from '../intel/options-implied';
import { scanWindow } from '../intel/violations';
import type { ExtraSection } from './extra';

const pct = (x: number, digits = 1) => `${(100 * x).toFixed(digits)}%`;
const num = (x: number, digits = 2) => (Number.isFinite(x) ? x.toFixed(digits) : '–');

export const carryVerified: ExtraSection<CarryVerifyReport> = {
  id: 'carryVerified',
  title: 'CARRY REFLEX ON FAVOURITES, hypothetical: nothing was bought',
  build(conn, nowMs) {
    const rows = [...conn.db.shadowCandidate.iter()].filter(r => r.kind === 'carry');
    return { kind: 'result', basis: 'favourites at 95–99¢ grouped by the reflex before the fact, scored from their resolutions only', rows: rows.length ? [carryVerifyReport(rows, nowMs)] : [] };
  },
  render: ({ rows }) =>
    rows.flatMap(r => [
      ...r.groups.map(g => {
        const scored = g.n === 0 ? 'none resolved' : `n=${g.n}, ${g.events} events  lost ${pct(g.lossRate, 2)} vs ${pct(g.impliedLossRate, 2)} implied, difference ${pct(g.diff, 2)} [${pct(g.low, 2)}, ${pct(g.high, 2)}]  disputed ${g.disputed}`;
        return `  ${g.grp.padEnd(13)} found ${String(g.found).padStart(4)}  ${scored}`;
      }),
      `  ${r.verdict}`,
    ]),
};

export const violations: ExtraSection<ViolationReport> = {
  id: 'violations',
  title: 'STRUCTURAL VIOLATIONS, hypothetical: scanned, never traded',
  build(conn) {
    const window = scanWindow(conn);
    return {
      kind: 'estimate',
      basis: 'profit at full depth at the best moment, as if every leg had filled; ladder direction is read from wording',
      rows: window ? [violationReport(conn.db.shadowCandidate.iter(), window)] : [],
    };
  },
  render: ({ rows }) =>
    rows.flatMap(r => [
      ...r.groups.map(g => `  ${g.grp.padEnd(11)} opened ${String(g.opened).padStart(5)}, seen twice ${String(g.persisted).padStart(5)}, median ${g.medianMinutes.toFixed(0)} min  $${num(g.usd)} = $${num(g.usdPerDay)}/day`),
      `  ${r.scans} scans; ${r.verdict}`,
    ]),
};

export const optionsImplied: ExtraSection<OptionsReport> = {
  id: 'optionsImplied',
  title: 'CRYPTO THRESHOLDS AGAINST LISTED OPTIONS, no trades',
  build(conn, nowMs) {
    const all = [...conn.db.fittedParam.iter()].filter(r => r.kind === OPTIONS);
    return { kind: 'result', basis: 'price bands stored before the fact and scored on the market price four hours later; expired events only', rows: all.length ? [optionsReport(optionsSummaries(all), nowMs)] : [] };
  },
  render: ({ rows }) =>
    rows.flatMap(r => {
      if (r.n === 0) return [`  ${r.verdict}`];
      // pinball loss in hundredths of a cent
      const loss = (x: { value: number; low: number; high: number }) => `${num(1e4 * x.value)} [${num(1e4 * x.low)}, ${num(1e4 * x.high)}]`;
      return [
        `  n=${r.n} on ${r.markets} markets, ${r.events} events (${r.openEvents} open)  mean gap ${pct(r.meanGap, 2)}  inside the band: options ${pct(r.coverageOptions)}, market ${pct(r.coverageMarket)}`,
        `  pinball loss ×10⁴, below zero = options better: vs market ${loss(r.versusMarket)}, vs random walk ${loss(r.versusWalk)}`,
        `  share of the gap closed before expiry ${num(r.closed.value)} [${num(r.closed.low)}, ${num(r.closed.high)}]`,
        `  ${r.verdict}`,
      ];
    }),
};
