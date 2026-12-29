import { describe, expect, it } from 'vitest';
import { reflexRecord, type ReflexPosition } from '../src';

const day = (n: number) => ({ microsSinceUnixEpoch: BigInt(20_000 + n) * 86_400_000_000n });
const pos = (o: Partial<ReflexPosition> = {}): ReflexPosition => ({
  mode: 'paper', strategy: 'reaction', origin: 'reflex', conditionId: '0xa', eventId: '', closed: true, realizedPnlUsd: 1, shares: 0, markPrice: 0.5, costUsd: 0, openedAt: day(0), ...o,
});
/** 60 closed trades on `events` events, two markets each, mostly winning */
const good = (events = 30) => Array.from({ length: 60 }, (_, i) => pos({ conditionId: `m${i}`, eventId: `e${i % events}`, realizedPnlUsd: i % 5 === 0 ? -0.5 : 1, openedAt: day(i % 12) }));

describe('reflex paper record', () => {
  it('passes on a long, positive record', () => {
    expect(reflexRecord(good())).toMatchObject({ proven: true, closed: 60, closedEvents: 30, events: 30, reasons: [] });
  });

  it('starts unproven', () => {
    const r = reflexRecord([]);
    expect(r.proven).toBe(false);
    expect(r.reasons).toHaveLength(5);
  });

  it('counts events, not markets', () => {
    const r = reflexRecord(good(19));
    expect(r.proven).toBe(false);
    expect(r.reasons).toEqual(['19/20 traded events']);
  });

  it('wants more than one lucky week', () => {
    const r = reflexRecord(good().map((p, i) => ({ ...p, openedAt: day(i % 4) })));
    expect(r.reasons).toEqual(['4/5 trading days']);
  });

  it('wants the interval above zero, not just a gain', () => {
    // +$30 in total, all of it from one event
    const lucky = good().map((p, i) => ({ ...p, realizedPnlUsd: p.eventId === 'e0' ? 60 : i % 2 ? 0.5 : -1.5 }));
    const r = reflexRecord(lucky);
    expect(r.pnlUsd).toBeGreaterThan(0);
    expect(r.reasons).toEqual(['95% interval of closed paper PnL is not above zero', '95% interval of paper PnL with open positions is not above zero']);
  });

  it('counts open losers at their mark', () => {
    const losers = Array.from({ length: 30 }, (_, i) => pos({ conditionId: `o${i}`, eventId: `x${i}`, closed: false, realizedPnlUsd: 0, shares: 10, markPrice: 0.1, costUsd: 5 }));
    expect(reflexRecord([...good(), ...losers])).toMatchObject({ proven: false, open: 30, closedEvents: 30, events: 60 });
  });

  it('is not carried by the marks of open positions when the closed trades lost', () => {
    const lost = good().map((p, i) => ({ ...p, realizedPnlUsd: -0.5 - (i % 3) / 10 }));
    const marked = good().map((p, i) => ({ ...p, conditionId: `o${i}`, eventId: `x${i}`, closed: false, realizedPnlUsd: 0, shares: 10, markPrice: 0.8, costUsd: 5 }));
    expect(reflexRecord([...lost, ...marked]).reasons).toEqual(['95% interval of closed paper PnL is not above zero']);
  });

  it('ignores live, mixed, signal and unrecorded positions', () => {
    for (const o of [{ mode: 'live' }, { origin: 'mixed' }, { origin: 'signal' }, { origin: '' }, { strategy: 'value' }]) {
      expect(reflexRecord(good().map(p => ({ ...p, ...o })))).toMatchObject({ proven: false, closed: 0, events: 0 });
    }
  });
});
