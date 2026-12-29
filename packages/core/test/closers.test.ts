// The three verdicts that were fixed before their data existed.
import { describe, expect, it } from 'vitest';
import { carryGroup, carryVerifyReport, type CarryShadowRow } from '../src/carryverify';
import { digitalBand } from '../src/implied';
import { optionsReport, summarizeOptionsEvent, type OptionsEventSummary } from '../src/optionsedge';
import { violationReport, type ScanWindow, type ViolationRow } from '../src/violations';

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 1, 1);
const at = (ms: number) => ({ microsSinceUnixEpoch: BigInt(ms) * 1000n });

describe('carry reflex verdict', () => {
  const row = (o: Partial<CarryShadowRow> & { foundMs?: number }): CarryShadowRow => ({
    kind: 'carry', grp: 'verified', conditionId: 'c', eventId: 'e', entryPrice: 0.96, status: 'open', detail: '{"prob":0.05}', foundAt: at(o.foundMs ?? NOW - 40 * DAY), ...o,
  });
  const scored = (n: number, losses: number, o: Partial<CarryShadowRow> = {}) => Array.from({ length: n }, (_, i) => row({ eventId: `e${i}`, status: 'scored', payout: i < losses ? 0 : 1, ...o }));

  it('never takes the word list, or silence, for a verdict', () => {
    expect(carryGroup({ prob: 0.03, provider: 'heuristic' }, 0.3)).toBe('unsure');
    expect(carryGroup(undefined, 0.3)).toBe('unsure');
    expect(carryGroup({ prob: 0.03, provider: 'jev' }, 0.3)).toBe('verified');
    expect(carryGroup({ prob: 0.2, provider: 'jev' }, 0.3)).toBe('unsure');
    expect(carryGroup({ prob: 0.3, provider: 'jev' }, 0.3)).toBe('not-verified');
  });

  it('passes only under half the implied loss rate, with the interval below zero', () => {
    // 96¢ implies 4% losses
    expect(carryVerifyReport(scored(300, 1), NOW).verdict).toMatch(/^passed/);
    // 1.67% is under half, but on 300 markets not clearly below 4%
    const thin = carryVerifyReport(scored(300, 5), NOW);
    expect(thin.groups[0].lossRate).toBeLessThan(0.02);
    expect(thin.groups[0].high).toBeGreaterThan(-0.005);
    // clearly below 4%, but not under half of it
    const mild = carryVerifyReport(scored(3000, 75), NOW);
    expect(mild.groups[0].high).toBeLessThan(0);
    expect(mild.verdict).toMatch(/^failed/);
    expect(carryVerifyReport([...scored(299, 0), row({ eventId: 'late' })], NOW).verdict).toMatch(/^collecting: 299 of 300/);
  });

  it('counts an event once, however many of its markets were bought', () => {
    const one = scored(300, 0, { eventId: 'same' });
    expect(carryVerifyReport(one, NOW).groups[0]).toMatchObject({ n: 300, events: 1 });
    expect(carryVerifyReport(one, NOW).verdict).toMatch(/^failed/);
  });

  it('counts a split settlement as half a loss and keeps the groups apart', () => {
    const r = carryVerifyReport([...scored(4, 0, { payout: 0.5, disputed: true }), ...scored(2, 2, { grp: 'unsure' })], NOW);
    expect(r.groups[0]).toMatchObject({ lossRate: 0.5, disputed: 4 });
    expect(r.groups[2]).toMatchObject({ grp: 'unsure', n: 2, lossRate: 1 });
  });

  it('gives up when 300 would take more than 90 days, judging by new arrivals and not by the first backlog', () => {
    const start = NOW - 11 * DAY;
    const backlog = Array.from({ length: 100 }, () => row({ foundMs: start }));
    const later = (perDay: number) => Array.from({ length: 10 * perDay }, (_, i) => row({ foundMs: start + (1 + (i % 10)) * DAY }));
    const slow = carryVerifyReport([...backlog, ...later(2)], NOW);
    expect(slow.verifiedPerDay).toBeCloseTo(2, 5);
    // 11 days gone, 180 still missing at 2 a day
    expect(slow.projectedDays).toBeCloseTo(101, 5);
    expect(slow.verdict).toMatch(/^failed: too few/);
    expect(carryVerifyReport([...backlog, ...later(4)], NOW).verdict).toMatch(/^collecting/);
  });

  it('does not call a missing provider a failure of the reflex', () => {
    const r = carryVerifyReport(Array.from({ length: 50 }, () => row({ grp: 'unsure', detail: '{"prob":null}' })), NOW);
    expect(r.verdict).toContain('System-1 provider is needed');
  });
});

describe('violation verdict', () => {
  const row = (seenCount: number, edgeUsd: number, minutes = 5 * (seenCount - 1)): ViolationRow => ({ kind: 'violation', grp: 'ladder', edgeUsd, seenCount, foundAt: at(NOW), lastSeenAt: at(NOW + minutes * 60_000) });
  const week = (o: Partial<ScanWindow> = {}): ScanWindow => ({ startMs: NOW - 7 * DAY, scans: 2016, days: 7, closedMs: NOW, ...o });

  it('counts only what two scans in a row saw, against $20 a day', () => {
    expect(violationReport([row(1, 100_000), row(2, 139)], week()).verdict).toMatch(/^failed: \$19.86/);
    expect(violationReport([row(2, 70), row(9, 70)], week()).verdict).toMatch(/^passed: \$20.00/);
  });

  it('measures the rate over the time that was really scanned', () => {
    const half = violationReport([row(2, 80)], week({ scans: 1152 }));
    expect(half.coveredDays).toBe(4);
    expect(half.usdPerDay).toBeCloseTo(20, 9);
    // three scans in, what already stood in the book is not a daily income
    expect(violationReport([row(2, 5)], week({ scans: 3, closedMs: undefined })).usdPerDay).toBe(5);
    expect(violationReport([], week({ scans: 900 })).verdict).toMatch(/^inconclusive/);
    expect(violationReport([], week({ closedMs: undefined })).verdict).toMatch(/^collecting/);
  });

  it('says how long they stayed', () => {
    expect(violationReport([row(1, 1), row(4, 1), row(3, 1)], week()).groups[0]).toMatchObject({ opened: 3, persisted: 2, medianMinutes: 10 });
  });
});

describe('options against the market', () => {
  const labels = { options: 'o', market: 'm', walk: 'w' };
  const EXPIRY = NOW - DAY;
  const MIN = 60_000;
  /** one forecast: the options say `implied`, the market says `mid`, and four hours later it stands at `later` */
  const bands = (market: string, hoursBefore: number, implied: number, mid: number, later: number) => {
    const madeAtMin = (EXPIRY - hoursBefore * 3_600_000) / MIN;
    const base = { market, madeAtMin, horizonMin: 240, realized: later, priceAtMade: mid };
    const life = hoursBefore * 3_600_000;
    return [{ ...base, model: 'o', ...digitalBand(implied, life, 240 * MIN)! }, { ...base, model: 'm', ...digitalBand(mid, life, 240 * MIN)! }];
  };

  it('finds the share of the gap that closed by the last price before expiry', () => {
    const s = summarizeOptionsEvent('BTC', EXPIRY, [...bands('a', 30, 0.6, 0.5, 0.52), ...bands('a', 5, 0.58, 0.58, 0.575)], labels)!;
    // 0.075 of a gap of 0.1; the second forecast has no gap and no weight
    expect(s.closed / s.gapSquared).toBeCloseTo(0.75, 3);
    expect(s).toMatchObject({ n: 2, markets: 1, nWalk: 0 });
    expect(summarizeOptionsEvent('BTC', EXPIRY, bands('a', 30, 0.6, 0.5, 0.52).slice(0, 1), labels)).toBeUndefined();
  });

  const events = (n: number, f: (i: number) => Partial<OptionsEventSummary>): OptionsEventSummary[] =>
    Array.from({ length: n }, (_, i) => ({
      asset: i % 2 ? 'BTC' : 'ETH', expiryMs: NOW - Math.floor(i / 2) * DAY - 1, firstMadeMin: (NOW - 25 * DAY) / MIN, n: 100, markets: 5, lossOptions: 1, lossMarket: 1, coveredOptions: 80, coveredMarket: 80,
      nWalk: 0, lossWalk: 0, lossOptionsOnWalk: 0, absGap: 1, closed: 0.5, gapSquared: 1, ...f(i),
    }));

  it('needs a better forecast and a gap that closes, in that order', () => {
    expect(optionsReport(events(40, i => ({ lossOptions: 0.9 + 0.01 * (i % 3) })), NOW).verdict).toMatch(/^passed/);
    expect(optionsReport(events(40, i => ({ lossOptions: 0.9 + 0.01 * (i % 3), closed: i % 2 ? 1 : -1 })), NOW).verdict).toMatch(/^failed.*does not close/);
    expect(optionsReport(events(40, i => ({ lossOptions: i % 2 ? 0.5 : 1.5 })), NOW).verdict).toMatch(/^failed.*no edge/);
  });

  it('waits for three weeks and thirty expired events', () => {
    expect(optionsReport(events(29, () => ({ lossOptions: 0.5 })), NOW).verdict).toMatch(/^collecting/);
    expect(optionsReport(events(40, () => ({ lossOptions: 0.5, firstMadeMin: (NOW - 20 * DAY) / MIN })), NOW).verdict).toMatch(/^collecting/);
    const open = optionsReport(events(40, () => ({ lossOptions: 0.5, expiryMs: NOW + DAY })), NOW);
    expect(open).toMatchObject({ events: 0, openEvents: 40, n: 0 });
  });
});
