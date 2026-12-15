import { describe, expect, it } from 'vitest';
import { fillRestingBuy, initialQueueAhead, markout, type RestingBuy } from '../src/makerfill';

const order: RestingBuy = { price: 0.48, remaining: 100, queueAhead: 250 };

describe('initialQueueAhead', () => {
  const bids = [
    { price: 0.49, size: 500 },
    { price: 0.48, size: 250 },
    { price: 0.47, size: 900 },
  ];
  it('is the visible size at our price', () => {
    expect(initialQueueAhead(bids, 0.48)).toBe(250);
  });
  it('sums duplicate levels and tolerates float noise', () => {
    expect(initialQueueAhead([...bids, { price: 0.1 + 0.38, size: 50 }], 0.48)).toBe(300);
  });
  it('is 0 when we open a new level or the input is bad', () => {
    expect(initialQueueAhead(bids, 0.485)).toBe(0);
    expect(initialQueueAhead([], 0.48)).toBe(0);
    expect(initialQueueAhead(bids, NaN)).toBe(0);
    expect(initialQueueAhead([{ price: 0.48, size: NaN }, { price: 0.48, size: -5 }], 0.48)).toBe(0);
  });
});

describe('fillRestingBuy', () => {
  it('never fills on a taker buy', () => {
    expect(fillRestingBuy(order, { price: 0.48, size: 1000, takerSide: 'BUY' })).toEqual({ fill: 0, queueAhead: 250 });
    expect(fillRestingBuy(order, { price: 0.4, size: 1000, takerSide: 'BUY' })).toEqual({ fill: 0, queueAhead: 250 });
  });
  it('ignores sells above our price', () => {
    expect(fillRestingBuy(order, { price: 0.49, size: 1000, takerSide: 'SELL' })).toEqual({ fill: 0, queueAhead: 250 });
  });
  it('a sell at our price eats the queue first', () => {
    expect(fillRestingBuy(order, { price: 0.48, size: 100, takerSide: 'SELL' })).toEqual({ fill: 0, queueAhead: 150 });
    expect(fillRestingBuy(order, { price: 0.48, size: 250, takerSide: 'SELL' })).toEqual({ fill: 0, queueAhead: 0 });
  });
  it('fills with what is left of the print after the queue', () => {
    expect(fillRestingBuy(order, { price: 0.48, size: 300, takerSide: 'SELL' })).toEqual({ fill: 50, queueAhead: 0 });
  });
  it('caps the fill at our remaining size', () => {
    expect(fillRestingBuy(order, { price: 0.48, size: 5000, takerSide: 'SELL' })).toEqual({ fill: 100, queueAhead: 0 });
  });
  it('fills at the front of the queue straight away', () => {
    const front = { ...order, queueAhead: 0 };
    expect(fillRestingBuy(front, { price: 0.48, size: 30, takerSide: 'SELL' })).toEqual({ fill: 30, queueAhead: 0 });
  });
  it('a print strictly through our price skips the queue and clears it', () => {
    expect(fillRestingBuy(order, { price: 0.47, size: 40, takerSide: 'SELL' })).toEqual({ fill: 40, queueAhead: 0 });
    expect(fillRestingBuy(order, { price: 0.3, size: 4000, takerSide: 'SELL' })).toEqual({ fill: 100, queueAhead: 0 });
  });
  it('treats float noise around our price as at our price', () => {
    const r = fillRestingBuy(order, { price: 0.1 + 0.38, size: 100, takerSide: 'SELL' });
    expect(r).toEqual({ fill: 0, queueAhead: 150 });
  });
  it('replays a sequence to a complete fill', () => {
    let o = { ...order };
    let filled = 0;
    for (const size of [100, 100, 100, 100]) {
      const r = fillRestingBuy(o, { price: 0.48, size, takerSide: 'SELL' });
      filled += r.fill;
      o = { ...o, remaining: o.remaining - r.fill, queueAhead: r.queueAhead };
    }
    expect(filled).toBe(100);
    expect(o.remaining).toBe(0);
    expect(fillRestingBuy(o, { price: 0.48, size: 100, takerSide: 'SELL' }).fill).toBe(0);
  });
  it('returns finite zeros for invalid input', () => {
    const bad = [
      fillRestingBuy({ price: NaN, remaining: 100, queueAhead: 10 }, { price: 0.48, size: 50, takerSide: 'SELL' }),
      fillRestingBuy(order, { price: NaN, size: 50, takerSide: 'SELL' }),
      fillRestingBuy(order, { price: 0.48, size: NaN, takerSide: 'SELL' }),
      fillRestingBuy(order, { price: 0.48, size: -10, takerSide: 'SELL' }),
      fillRestingBuy({ price: 0.48, remaining: NaN, queueAhead: NaN }, { price: 0.48, size: 50, takerSide: 'SELL' }),
      fillRestingBuy({ price: 0.48, remaining: -5, queueAhead: -5 }, { price: 0.47, size: Infinity, takerSide: 'SELL' }),
    ];
    for (const r of bad) {
      expect(r.fill).toBe(0);
      expect(Number.isFinite(r.queueAhead)).toBe(true);
      expect(r.queueAhead).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('markout', () => {
  it('is positive for a buy when the mid ends above the fill', () => {
    expect(markout(0.48, 'BUY', 0.5)).toBeCloseTo(0.02, 12);
  });
  it('is negative for a buy that was picked off', () => {
    expect(markout(0.48, 'BUY', 0.44)).toBeCloseTo(-0.04, 12);
  });
  it('flips sign for a sell', () => {
    expect(markout(0.52, 'SELL', 0.5)).toBeCloseTo(0.02, 12);
    expect(markout(0.52, 'SELL', 0.56)).toBeCloseTo(-0.04, 12);
  });
  it('is 0 when unchanged or invalid', () => {
    expect(markout(0.5, 'BUY', 0.5)).toBe(0);
    expect(markout(NaN, 'BUY', 0.5)).toBe(0);
    expect(markout(0.5, 'SELL', Infinity)).toBe(0);
  });
});
