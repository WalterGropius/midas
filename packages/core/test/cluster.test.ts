import { describe, expect, it } from 'vitest';
import { clusterSe, eventDayBootstrap, intervalPValue, normalTail, studentFromNormal, studentTail } from '../src';

describe('intervals over markets, events and days', () => {
  // 30 markets in 3 events: each event settles one way, so there are 3 bets, not 30
  const rows = Array.from({ length: 30 }, (_, i) => ({ market: `m${i}`, event: `e${i % 3}`, day: i, value: [0.3, 0.2, -0.1][i % 3] + 0.01 * (i % 5) }));
  const alone = rows.map(r => ({ ...r, event: r.market }));

  it('is far wider when 30 markets are 3 events', () => {
    const perMarket = eventDayBootstrap(alone);
    const clustered = eventDayBootstrap(rows);
    expect(clustered).toMatchObject({ n: 30, markets: 30, events: 3 });
    expect(clustered.mean).toBeCloseTo(perMarket.mean, 12);
    expect(clustered.high - clustered.low).toBeGreaterThan(2 * (perMarket.high - perMarket.low));
    // the claim "above zero" survives per market and not per event
    expect(perMarket.low).toBeGreaterThan(0);
    expect(clustered.low).toBeLessThan(0);
  });

  it('counts days the same way', () => {
    const oneBadDay = eventDayBootstrap(alone.map((r, i) => ({ ...r, day: i % 3 })));
    expect(oneBadDay.days).toBe(3);
    expect(oneBadDay.low).toBeLessThan(0);
  });

  it('is never narrower than per market, even when an event’s outcomes cancel', () => {
    // one winner and one loser in each event: the event means are all alike
    const cancelling = Array.from({ length: 40 }, (_, i) => ({ market: `m${i}`, event: `e${i >> 1}`, day: i, value: i % 2 ? 1 : -0.9 }));
    const perMarket = eventDayBootstrap(cancelling.map(r => ({ ...r, event: r.market })));
    const clustered = eventDayBootstrap(cancelling);
    expect(clustered.low).toBeLessThanOrEqual(perMarket.low);
    expect(clustered.high).toBeGreaterThanOrEqual(perMarket.high);
  });
});

describe('tails', () => {
  it('match the tables', () => {
    expect(normalTail(1.959964)).toBeCloseTo(0.025, 6);
    expect(normalTail(4.5) / 3.3977e-6).toBeCloseTo(1, 3);
    expect(studentTail(2.0452, 29)).toBeCloseTo(0.025, 4);
    expect(studentTail(2.7764, 4)).toBeCloseTo(0.025, 2);
    expect(studentTail(-2.0452, 29)).toBeCloseTo(0.975, 4);
    expect(studentFromNormal(1.644854, 19)).toBeCloseTo(1.7291, 3);
  });
  it('one cluster proves nothing', () => {
    expect(clusterSe([1, 2, 3], ['a', 'a', 'a'])).toEqual({ se: Infinity, clusters: 1 });
    expect(studentTail(50, 0)).toBe(1);
    expect(intervalPValue(1, 0.9, 1)).toBe(1);
    expect(intervalPValue(1, undefined, 50)).toBe(1);
  });
  it('an independent-sample error is the textbook one', () => {
    const xs = [3, 1, 4, 1, 5, 9, 2, 6];
    const mean = 31 / 8;
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / 7);
    expect(clusterSe(xs, xs.map((_, i) => String(i))).se).toBeCloseTo(sd / Math.sqrt(8), 12);
  });
});
