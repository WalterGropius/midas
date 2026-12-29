// The three sections as a reader sees them: empty until there is something to
// say, labelled for what they are, and never with a broken number.
import { describe, expect, it } from 'vitest';
import { carryVerified, optionsImplied, violations } from '../src/report/closers';
import { WINDOW_KEY } from '../src/intel/violations';

const NOW = Date.UTC(2027, 0, 10);
const at = (minAgo: number) => ({ microsSinceUnixEpoch: BigInt(NOW - minAgo * 60_000) * 1000n });

function conn(tables: Record<string, any[]>): any {
  const db = new Proxy({}, { get: (_, name: string) => ({ iter: () => (tables[name] ?? []).values(), key: { find: (k: string) => (tables[name] ?? []).find(r => r.key === k) } }) });
  return { db };
}
const text = (section: typeof carryVerified | typeof violations | typeof optionsImplied, tables: Record<string, any[]>) => {
  const s = section.build(conn(tables), NOW) as any;
  return { rows: s.rows, kind: s.kind, lines: (section.render as any)(s).join('\n') as string };
};

describe('report sections', () => {
  it('stay out of the report until the first observation', () => {
    for (const s of [carryVerified, violations, optionsImplied]) expect(text(s, {}).rows).toEqual([]);
  });

  it('show carry by group, with the kinds in one table kept apart', () => {
    const base = { kind: 'carry', conditionId: 'c', eventId: 'e', entryPrice: 0.97, detail: '{"prob":0.02}', foundAt: at(1440 * 3) };
    const r = text(carryVerified, { shadowCandidate: [{ ...base, grp: 'verified', status: 'scored', payout: 1, disputed: true }, { ...base, grp: 'unsure', status: 'open' }, { ...base, kind: 'premium', grp: 'verified', status: 'open' }] });
    expect(r.kind).toBe('result');
    expect(r.lines).toMatch(/verified +found +1 +n=1, 1 events  lost 0\.00% vs 3\.00% implied/);
    expect(r.lines).toContain('disputed 1');
    expect(r.lines).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('call violations an estimate, and say what a scan-week is worth so far', () => {
    const w = { key: WINDOW_KEY, value: JSON.stringify({ startMs: NOW - 86_400_000, scans: 288, days: 7 }) };
    const v = { kind: 'violation', grp: 'ladder', edgeUsd: 6, seenCount: 2, foundAt: at(10), lastSeenAt: at(5) };
    const r = text(violations, { fittedParam: [w], shadowCandidate: [v] });
    expect(r.kind).toBe('estimate');
    expect(r.lines).toContain('$6.00 = $6.00/day');
    expect(r.lines).toContain('collecting: 1.0 of 7 days');
    expect(text(violations, { fittedParam: [w] }).lines).toContain('288 scans');
  });

  it('show the options comparison only over expired events', () => {
    const event = (expiryMs: number, value: object | null) => ({ kind: 'options-implied', key: String(expiryMs), value: JSON.stringify(value) });
    const sums = { asset: 'BTC', firstMadeMin: NOW / 60_000 - 1440, n: 10, markets: 2, lossOptions: 0.1, lossMarket: 0.2, coveredOptions: 8, coveredMarket: 8, nWalk: 0, lossWalk: 0, lossOptionsOnWalk: 0, absGap: 0.1, closed: 1, gapSquared: 2 };
    expect(text(optionsImplied, { fittedParam: [event(NOW + 1, null)] }).lines).toMatch(/^ {2}collecting: 0 forecasts/);
    const r = text(optionsImplied, { fittedParam: [event(NOW - 1, { ...sums, expiryMs: NOW - 1 }), event(NOW + 1, { ...sums, expiryMs: NOW + 1 })] });
    expect(r.lines).toContain('n=10 on 2 markets, 1 events (1 open)');
    expect(r.lines).toContain('vs market -100.00 [–, –]');
    expect(r.lines).not.toMatch(/NaN|undefined|Infinity/);
  });
});
