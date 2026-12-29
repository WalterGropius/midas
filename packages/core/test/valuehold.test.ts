import { describe, expect, it } from 'vitest';
import { holdEdge, shouldInvalidate } from '../src';

const MIN = 60_000;
const at = (min: number, edge: number) => ({ atMs: min * MIN, holdEdge: edge });

describe('holding against selling now', () => {
  it('compares fair value with the bid after the fee, on either side', () => {
    expect(holdEdge({ outcome: 'YES', fairYes: 0.4, bid: 0.5, feeRate: 0 })).toBeCloseTo(-0.1, 12);
    expect(holdEdge({ outcome: 'NO', fairYes: 0.4, bid: 0.5, feeRate: 0 })).toBeCloseTo(0.1, 12);
    // selling at 50¢ costs 1.25¢ a share
    expect(holdEdge({ outcome: 'YES', fairYes: 0.49, bid: 0.5, feeRate: 0.05 })).toBeCloseTo(0.0025, 12);
  });
});

describe('invalidating a thesis', () => {
  it('needs two forecasts half an hour apart, not one, and not two in a hurry', () => {
    expect(shouldInvalidate([], 0.02)).toBe(false);
    expect(shouldInvalidate([at(0, -0.1)], 0.02)).toBe(false);
    expect(shouldInvalidate([at(0, -0.1), at(29, -0.1)], 0.02)).toBe(false);
    expect(shouldInvalidate([at(30, -0.1), at(0, -0.1)], 0.02)).toBe(true);
    // frequent forecasts add up as long as they agree
    expect(shouldInvalidate([at(0, -0.1), at(12, -0.1), at(24, -0.1), at(36, -0.1)], 0.02)).toBe(true);
  });

  it('starts again after a forecast that still supports the position', () => {
    expect(shouldInvalidate([at(0, -0.1), at(20, 0.05), at(40, -0.1)], 0.02)).toBe(false);
    expect(shouldInvalidate([at(0, -0.1), at(40, -0.1), at(60, 0.01)], 0.02)).toBe(false);
  });

  it('holds while the loss is within the minimum edge or only the fee is in the way', () => {
    expect(shouldInvalidate([at(0, -0.02), at(40, -0.02)], 0.02)).toBe(false);
    const edge = holdEdge({ outcome: 'YES', fairYes: 0.475, bid: 0.5, feeRate: 0.05 });
    expect(shouldInvalidate([at(0, edge), at(40, edge)], 0.02)).toBe(false);
    const free = holdEdge({ outcome: 'YES', fairYes: 0.475, bid: 0.5, feeRate: 0 });
    expect(shouldInvalidate([at(0, free), at(40, free)], 0.02)).toBe(true);
  });
});
