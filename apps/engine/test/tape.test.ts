// The trade tape must carry trades from both tokens of a market: a trade
// prints only on the token the taker traded, and paper resting orders fill
// from the tape. Messages are the venue's own shape, recorded 2026-12-21.
import { describe, expect, it } from 'vitest';
import { fillRestingBuy } from '@midas/core';
import { MarketHub } from '../src/market/hub';
import { PrintTape, printForOutcome, streamTokens, toYesPrint } from '../src/market/tape';
import { venueTradeMs } from '../src/venues/polymarket-stream';

const M = { conditionId: '0x02bfd9', yesTokenId: 'yes-token', noTokenId: 'no-token' };
const now = Date.now();
const trade = (asset_id: string, side: string, price: string, size: string, timestamp = String(now), transaction_hash = '') => ({
  market: M.conditionId, asset_id, price, size, fee_rate_bps: '0', side, timestamp, event_type: 'last_trade_price', transaction_hash,
});

function hubWith(market = M) {
  const conn = { db: { priceBar: { onInsert() {}, onDelete() {} } } } as any;
  const hub = new MarketHub(conn);
  (hub as any).tape.watch(market);
  return { hub, feed: (m: unknown) => (hub.stream as any).handle(m) };
}

describe('both tokens of a market', () => {
  it('subscribes to the YES and the NO token, once each', () => {
    expect(streamTokens([M, M, { yesTokenId: 'k', noTokenId: 'k' }, { yesTokenId: 'y2', noTokenId: '' }])).toEqual(['yes-token', 'no-token', 'k', 'y2']);
  });

  it('restates a NO print in YES terms', () => {
    expect(toYesPrint('c', 'NO', { price: 0.75, size: 320.4, side: 'BUY', tsMs: 5 })).toEqual({ conditionId: 'c', price: 0.25, size: 320.4, takerSide: 'SELL', tsMs: 5 });
    expect(toYesPrint('c', 'YES', { price: 0.26, size: 5, side: 'BUY', tsMs: 5 }).takerSide).toBe('BUY');
  });

  it('puts a NO-token trade on the tape the hub hands to paper fills', () => {
    const { hub, feed } = hubWith();
    feed(trade('yes-token', 'BUY', '0.26', '38.461539'));
    feed(trade('no-token', 'BUY', '0.75', '320.4', String(now + 1)));
    feed(trade('someone-else', 'BUY', '0.5', '10'));
    const prints = hub.drainPrints();
    expect(prints.map(p => [p.takerSide, +p.price.toFixed(4), p.size])).toEqual([['BUY', 0.26, 38.461539], ['SELL', 0.25, 320.4]]);
    expect(prints[1].tsMs).toBe(now + 1);
    expect(hub.drainPrints()).toEqual([]);
  });

  it('fills a resting YES bid from a NO-token buy, and a resting NO bid from a YES-token buy', () => {
    const { hub, feed } = hubWith();
    feed(trade('no-token', 'BUY', '0.75', '100'));
    const [p] = hub.drainPrints();
    // before the fix this print never reached the tape and the bid stayed unfilled
    expect(fillRestingBuy({ price: 0.25, remaining: 40, queueAhead: 30 }, printForOutcome('YES', p))).toEqual({ fill: 40, queueAhead: 0 });
    expect(fillRestingBuy({ price: 0.24, remaining: 40, queueAhead: 0 }, printForOutcome('YES', p)).fill).toBe(0);

    feed(trade('yes-token', 'BUY', '0.26', '50'));
    const [q] = hub.drainPrints();
    expect(fillRestingBuy({ price: 0.74, remaining: 80, queueAhead: 10 }, printForOutcome('NO', q))).toEqual({ fill: 40, queueAhead: 0 });
  });

  it('counts a trade once when the venue shows it on both tokens', () => {
    const tape = new PrintTape();
    tape.watch(M);
    const base = { price: 0.26, size: 25, side: 'BUY' as const, tsMs: 1000 };
    expect(tape.add({ tokenId: 'yes-token', ...base })).toBe(true);
    expect(tape.add({ tokenId: 'no-token', price: 0.74, size: 25, side: 'SELL', tsMs: 1000 })).toBe(false);
    // two equal prints on the same token are two trades
    expect(tape.add({ tokenId: 'yes-token', ...base })).toBe(true);
    expect(tape.add({ tokenId: 'no-token', price: 0.74, size: 25, side: 'SELL', tsMs: 1000 })).toBe(false);
    // a different trade at the same instant on the other token is kept
    expect(tape.add({ tokenId: 'no-token', price: 0.74, size: 26, side: 'SELL', tsMs: 1000 })).toBe(true);
    expect(tape.add({ tokenId: 'no-token', price: 0.74, size: 25, side: 'SELL', tsMs: 1001 })).toBe(true);
    expect(tape.drain()).toHaveLength(4);
  });

  it('quotes from the YES book only, so the mirror book cannot overwrite it', () => {
    const { hub, feed } = hubWith();
    feed({ event_type: 'book', asset_id: 'yes-token', bids: [{ price: '0.25', size: '10' }], asks: [{ price: '0.27', size: '10' }] });
    feed({ event_type: 'book', asset_id: 'no-token', bids: [{ price: '0.73', size: '10' }], asks: [{ price: '0.75', size: '10' }] });
    expect((hub as any).live.get(M.conditionId)).toMatchObject({ bid: 0.25, ask: 0.27 });
  });

  it('keeps a venue without a second token in YES terms', () => {
    const tape = new PrintTape();
    tape.watch({ conditionId: 'kalshi:X', yesTokenId: 'X', noTokenId: 'X' });
    expect(tape.tokenOf('X')?.outcome).toBe('YES');
  });

  it('stamps a trade with the venue time, and with ours when the venue time is absurd', () => {
    expect(venueTradeMs('1797885097767', 1797885097941)).toBe(1797885097767);
    expect(venueTradeMs('1797885097', 1797885097941)).toBe(1797885097941);
    expect(venueTradeMs(undefined, 42)).toBe(42);
  });
});
