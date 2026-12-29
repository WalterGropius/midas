// How often do structural violations open, for how long, and is it worth $20 a
// day? One cross-section (2026-12-21) found almost nothing standing in the
// book; this judges a week of scans instead (intel/violations.ts), with the
// rule fixed before the first one.

/** Minutes between two scans. */
export const SCAN_EVERY_MIN = 5;
/** share of the window that must really have been scanned */
const MIN_COVERAGE = 0.5;
/** below this a day, arbitrage of this kind does not pay for being built */
const MIN_USD_PER_DAY = 20;

export interface ViolationRow {
  kind: string;
  /** 'yes-basket' | 'no-basket' | 'ladder' */
  grp: string;
  /** largest profit at depth seen while it was open */
  edgeUsd: number;
  /** scans that saw it, with none in between that looked and did not */
  seenCount: number;
  foundAt: { microsSinceUnixEpoch: bigint };
  lastSeenAt: { microsSinceUnixEpoch: bigint };
}

/** When the scanning started and how often it really ran. */
export interface ScanWindow {
  startMs: number;
  scans: number;
  /** length the window was asked to have */
  days: number;
  /** set once the window is over */
  closedMs?: number;
}

export interface ViolationGroup {
  grp: string;
  opened: number;
  /** seen in at least two consecutive scans, so somebody with our delay could have acted */
  persisted: number;
  /** minutes from the first to the last sighting, median over all; 0 = gone by the next scan */
  medianMinutes: number;
  /** profit at depth of the persisted ones, each counted once at its best moment */
  usd: number;
  usdPerDay: number;
}

export interface ViolationReport {
  groups: ViolationGroup[];
  scans: number;
  /** days the scans cover; hours the engine was off are not in it */
  coveredDays: number;
  usdPerDay: number;
  verdict: string;
}

/**
 * Under $20 a day from violations seen in two consecutive scans, and the
 * arbitrage line is retired. The profit is an upper bound (best moment, whole
 * depth, every leg filled), so "failed" is safe to act on while "passed" only
 * earns a closer look.
 */
export function violationReport(rows: Iterable<ViolationRow>, window: ScanWindow | undefined): ViolationReport {
  const byGroup = new Map<string, ViolationRow[]>();
  for (const r of rows) if (r.kind === 'violation') byGroup.set(r.grp, [...(byGroup.get(r.grp) ?? []), r]);
  const scans = window?.scans ?? 0;
  const coveredDays = (scans * SCAN_EVERY_MIN) / 1440;
  const minutesOpen = (r: ViolationRow) => Number(r.lastSeenAt.microsSinceUnixEpoch - r.foundAt.microsSinceUnixEpoch) / 60e6;
  const groups = [...byGroup]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([grp, rs]): ViolationGroup => {
      const persisted = rs.filter(r => r.seenCount >= 2);
      const minutes = rs.map(minutesOpen).sort((a, b) => a - b);
      const usd = persisted.reduce((s, r) => s + r.edgeUsd, 0);
      return {
        grp,
        opened: rs.length,
        persisted: persisted.length,
        medianMinutes: minutes[Math.floor(minutes.length / 2)],
        usd,
        // over at least a day: what stood in the book at the first scan is not a rate
        usdPerDay: usd / Math.max(1, coveredDays),
      };
    });
  const usdPerDay = groups.reduce((s, g) => s + g.usdPerDay, 0);
  return { groups, scans, coveredDays, usdPerDay, verdict: verdict(window, coveredDays, usdPerDay) };
}

function verdict(w: ScanWindow | undefined, coveredDays: number, usdPerDay: number): string {
  if (!w) return 'collecting: no scan yet';
  const rate = `$${usdPerDay.toFixed(2)} a day from violations seen in two consecutive scans`;
  if (w.closedMs === undefined) return `collecting: ${coveredDays.toFixed(1)} of ${w.days} days scanned, ${rate} so far`;
  if (coveredDays < MIN_COVERAGE * w.days) return `inconclusive: the window is over, but only ${coveredDays.toFixed(1)} of its ${w.days} days were scanned`;
  return usdPerDay < MIN_USD_PER_DAY
    ? `failed: ${rate}, under $${MIN_USD_PER_DAY}; retire the arbitrage line and keep the scanner as an alert`
    : `passed: ${rate}, at least $${MIN_USD_PER_DAY}; this is an upper bound, so measure real fills before building anything`;
}
