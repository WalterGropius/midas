import { describe, expect, it } from 'vitest';
import { findLadders, ladderKeys, profitAtDepth, takeDisjoint } from '../src/consistency';
import { makeFeeFn, NO_FEES } from '../src/kelly';

const nesting = (q: string, kind: 'date' | 'number') => ladderKeys(q).find(k => k.kind === kind)?.narrows;

describe('which way a question nests', () => {
  it.each([
    ['Will the price of Bitcoin be above $46,000 on December 30?', 1],
    ['Will Solana dip to $90 in December?', -1],
    ['Will Alphabet (GOOGL) hit (low) $150 in December?', -1],
    ['Will Alphabet (GOOGL) hit (high) $250 in December?', 1],
    ['Will a 7.5+ earthquake occur worldwide?', 1],
    ['Will fewer than 5 bills pass?', -1],
  ])('%s', (q, narrows) => expect(nesting(q, 'number')).toBe(narrows));

  it('refuses wording that does not say', () => {
    // one event asked about falling to 35% and rising to 45% in the same words
    expect(ladderKeys("Will Trump's approval rating hit 45%?")).toEqual([]);
    // a negation turns the word round
    expect(ladderKeys('Will inflation be no more than 3%?')).toEqual([]);
    expect(ladderKeys('Will the index not exceed 50?')).toEqual([]);
    expect(nesting('Will Bitcoin be between $46,000 and $48,000?', 'number')).toBeUndefined();
    expect(nesting('Will the S&P 500 close above 7,000?', 'number')).toBeUndefined();
    expect(ladderKeys('Will it happen on March 3?')).toEqual([]);
  });

  it('reads a threshold next to a date and a clock time', () => {
    const [k] = ladderKeys('Bitcoin above 50,000 on December 29, 4PM ET?');
    expect(k).toMatchObject({ kind: 'number', x: 50_000, template: 'bitcoin above <n> on december 29, 4pm et?' });
    expect(ladderKeys('Will Reya FDV be above $1.5B?')[0].x).toBe(1.5e9);
  });
});

describe('ladders of one event', () => {
  const rung = (question: string, end: string) => ({ market: question, question, endMs: Date.parse(end) });

  it('orders deadlines by when the markets end, not by the month in the title', () => {
    const feb = 'IPO by February 28?';
    const dec = 'IPO by December 31?';
    const [l] = findLadders([rung(feb, '2027-02-28T23:59:00Z'), rung(dec, '2026-12-31T23:59:00Z')]);
    expect(l.pairs).toEqual([{ wide: feb, narrow: dec }]);
  });

  it('makes the higher threshold the narrower question, and only for one and the same moment', () => {
    const q = (x: string) => `Will Bitcoin be above $${x} at the close?`;
    const same = findLadders([rung(q('110k'), '2026-12-31'), rung(q('100k'), '2026-12-31'), rung(q('120k'), '2026-12-31')]);
    expect(same).toHaveLength(1);
    expect(same[0].pairs).toHaveLength(3);
    expect(same[0].pairs).toContainEqual({ wide: q('100k'), narrow: q('110k') });
    // above 100k on Tuesday says nothing about above 110k on Friday
    expect(findLadders([rung(q('100k'), '2026-12-29'), rung(q('110k'), '2026-12-31')])).toEqual([]);
  });
});

describe('profit at depth', () => {
  const leg = (id: string, asks: [number, number][], rate = 0) => ({ id, asks: asks.map(([price, size]) => ({ price, size })), fee: rate ? makeFeeFn(rate) : NO_FEES, minShares: 5 });

  it('buys down the book until a pair costs a dollar', () => {
    const p = profitAtDepth('yes', [leg('wide', [[0.4, 10], [0.45, 10], [0.6, 99]]), leg('narrow-no', [[0.5, 15], [0.53, 99]])]);
    // 10 × 0.10 + 5 × 0.05 + 5 × 0.02; the next share costs 1.13
    expect(p.sets).toBe(20);
    expect(p.profitUsd).toBeCloseTo(1.35, 9);
  });

  it('counts the fee, and ignores what is smaller than the venue accepts', () => {
    const both = (rate: number, size: number) => profitAtDepth('yes', [leg('a', [[0.49, size]], rate), leg('b', [[0.5, size]], rate)]).profitUsd;
    expect(both(0, 100)).toBeCloseTo(1, 9);
    expect(both(0.05, 100)).toBe(0);
    expect(both(0, 4)).toBe(0);
  });

  it('sells one offer once, however many pairs it is part of', () => {
    const pairs = [
      { wide: 'a', narrow: 'c', profitUsd: 5 },
      { wide: 'a', narrow: 'b', profitUsd: 4 },
      { wide: 'b', narrow: 'd', profitUsd: 1 },
      { wide: 'e', narrow: 'f', profitUsd: 0 },
    ];
    expect(takeDisjoint(pairs).map(p => p.wide + p.narrow)).toEqual(['ac', 'bd']);
  });
});
