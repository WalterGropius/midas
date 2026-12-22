import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { execute } from '../src/trade/executor';
import { Reconciler, type LiveVenue, type VenueOrderState, type VenuePosition, type VenueTrade } from '../src/trade/reconcile';
import { tsFromMs } from '../src/util/time';
import { isRefusal, LazyClient, parseOrderState, parseTrade, polymarket, polymarketLive } from '../src/venues/polymarket';

const T0 = Date.parse('2026-12-21T12:00:00Z');
let now = T0;

/** The tables and reducers involved, with the semantics of the module. */
function world() {
  const t = {
    session: [{ id: 1n, name: 'live one', mode: 'live', status: 'running', statusReason: '', liveApproved: true, cashUsd: 100, bankrollUsd: 100 }] as any[],
    market: [{ conditionId: '0xm', question: 'Will it?', slug: 'm', yesTokenId: 'Y', noTokenId: 'N', tickSize: 0.01, feeRate: 0.05, resolved: false, closed: false }] as any[],
    tradeOrder: [] as any[],
    venueFill: [] as any[],
    position: [] as any[],
    globalFlag: [] as any[],
  };
  const table = (rows: () => any[]) => ({
    iter: () => rows()[Symbol.iterator](),
    id: { find: (id: unknown) => rows().find(r => r.id === id) },
    key: { find: (key: unknown) => rows().find(r => r.key === key) },
    sessionId: { filter: (id: unknown) => rows().filter(r => r.sessionId === id) },
  });
  const reducers = {
    upsertOrders: async ({ orders }: any) => {
      for (const o of orders) {
        const i = t.tradeOrder.findIndex(x => x.ref === o.ref);
        if (i >= 0) t.tradeOrder[i] = { ...t.tradeOrder[i], ...o };
        else t.tradeOrder.push({ ...o, createdAt: tsFromMs(now) });
      }
    },
    bookVenueFill: async ({ key, orderRef, tradeId, fill: f }: any) => {
      if (t.venueFill.some(x => x.key === key)) return;
      const s = t.session.find(x => x.id === f.sessionId);
      const p = t.position.find(x => !x.closed && x.sessionId === f.sessionId && x.outcome === f.outcome);
      if (f.side === 'BUY') {
        if (f.shares * f.price + f.fee > s.cashUsd) throw new Error('insufficient cash');
        s.cashUsd -= f.shares * f.price + f.fee;
        if (p) p.shares += f.shares;
        else t.position.push({ sessionId: f.sessionId, conditionId: f.conditionId, outcome: f.outcome, shares: f.shares, closed: false, strategy: f.strategy });
      } else if (p) {
        s.cashUsd += f.shares * f.price - f.fee;
        p.shares -= f.shares;
        p.closed = p.shares <= 1e-6;
      }
      t.venueFill.push({ key, sessionId: f.sessionId, orderRef, tradeId, shares: f.shares, price: f.price, fee: f.fee, bookedAt: tsFromMs(now) });
      const i = t.tradeOrder.findIndex(x => x.ref === orderRef);
      t.tradeOrder[i] = { ...t.tradeOrder[i], filledSize: t.tradeOrder[i].filledSize + f.shares };
    },
    setSessionStatus: vi.fn(async ({ sessionId, status, reason }: any) => {
      Object.assign(t.session.find(x => x.id === sessionId), { status, statusReason: reason });
    }),
    bookFill: vi.fn(async () => undefined),
  };
  const alerts: string[] = [];
  const ctx = {
    conn: {
      db: Object.assign(Object.fromEntries(Object.keys(t).map(k => [k, table(() => (t as any)[k])])), { globalFlag: { key: { find: () => undefined } } }),
      reducers,
    },
    hub: { market: (id: string) => t.market.find(m => m.conditionId === id) },
    activity: () => undefined,
    alerts: { send: async (_k: string, text: string) => void alerts.push(text) },
  } as any;
  return { t, ctx, reducers, alerts };
}

/** A venue that says what the test tells it to. */
function fakeVenue() {
  const v = {
    list: [] as VenueTrade[],
    states: new Map<string, VenueOrderState>(),
    resting: [] as VenueOrderState[],
    held: [] as VenuePosition[],
    cancelled: [] as string[],
    on: undefined as Parameters<LiveVenue['stream']>[0] | undefined,
  };
  const venue: LiveVenue = {
    id: 'polymarket',
    configured: () => true,
    status: () => ({ state: 'ready', error: '', failures: 0 }),
    trades: async after => v.list.filter(t => t.tMs >= after),
    order: async id => v.states.get(id),
    openOrders: async () => v.resting,
    positions: async () => v.held,
    cancel: async id => void v.cancelled.push(id),
    stream: on => ((v.on = on), () => undefined),
  };
  return { v, venue };
}

const order = (o: Record<string, unknown> = {}) => ({
  ref: 'ord_1', sessionId: 1n, decisionRef: 'd', conditionId: '0xm', tokenId: 'Y', outcome: 'YES', side: 'BUY', price: 0.5, size: 20, status: 'open', mode: 'live',
  externalId: '0xo1', filledSize: 0, avgFillPrice: 0, feeUsd: 0, note: 'n', strategy: 'reaction', targetPrice: 0.7, stopPrice: 0.4, timeStopMicros: 0n, queueAhead: 0,
  createdAt: tsFromMs(T0), ...o,
});

const trade = (id: string, shares: number, o: Partial<VenueTrade> & { price?: number; orderId?: string; maker?: boolean } = {}): VenueTrade => ({
  id, tokenId: o.tokenId ?? 'Y', side: o.side ?? 'BUY', failed: o.failed ?? false, tMs: o.tMs ?? T0,
  fills: [{ orderId: o.orderId ?? '0xo1', maker: o.maker ?? false, legs: [{ shares, price: o.price ?? 0.5 }] }],
});

const state = (matched: number, s: VenueOrderState['state'], o: Partial<VenueOrderState> = {}): VenueOrderState => ({ id: '0xo1', tokenId: 'Y', side: 'BUY', matched, state: s, ...o });

const setup = (orders = [order()]) => {
  const w = world();
  w.t.tradeOrder.push(...orders);
  const f = fakeVenue();
  return { ...w, ...f, rec: new Reconciler(w.ctx, f.venue, () => now) };
};

beforeEach(() => void (now = T0 + 1000));

describe('live fill reconciliation', () => {
  it('books a fill once, however often and by whatever way it is reported', async () => {
    const { t, v, rec } = setup();
    const a = trade('t1', 20);
    v.list = [a, a];
    v.states.set('0xo1', state(20, 'matched'));
    await Promise.all([rec.ingest([a]), rec.ingest([a]), rec.pass(), rec.pass()]);
    // a restart remembers nothing but the ledger
    const again = setup();
    Object.assign(again.t, { venueFill: t.venueFill });
    expect(t.venueFill).toHaveLength(1);
    expect(t.position).toMatchObject([{ shares: 20, strategy: 'reaction' }]);
    // 20 × 0.50 plus the taker fee 20 × 0.05 × 0.25
    expect(t.session[0].cashUsd).toBeCloseTo(100 - 10 - 0.25, 6);
    expect(t.tradeOrder[0]).toMatchObject({ status: 'filled', filledSize: 20, avgFillPrice: 0.5, feeUsd: 0.25 });
  });

  it('follows an order from partial to full', async () => {
    const { t, v, rec } = setup();
    v.list = [trade('t1', 8)];
    v.states.set('0xo1', state(8, 'live'));
    await rec.pass();
    expect(t.tradeOrder[0]).toMatchObject({ status: 'open', filledSize: 8 });
    v.list.push(trade('t2', 12, { price: 0.48 }));
    v.states.set('0xo1', state(20, 'matched'));
    await rec.pass();
    expect(t.tradeOrder[0]).toMatchObject({ status: 'filled', filledSize: 20 });
    expect(t.tradeOrder[0].avgFillPrice).toBeCloseTo((8 * 0.5 + 12 * 0.48) / 20, 9);
    expect(t.position[0].shares).toBe(20);
  });

  it('closes a cancelled or expired order on what it did fill', async () => {
    for (const [filled, status] of [[0, 'cancelled'], [5, 'partial']] as const) {
      const { t, v, rec } = setup();
      if (filled) v.list = [trade('t1', filled)];
      v.states.set('0xo1', state(filled, 'cancelled'));
      await rec.pass();
      expect(t.tradeOrder[0]).toMatchObject({ status, filledSize: filled });
      expect(t.session[0].status).toBe('running');
    }
  });

  it('does not close an order whose fills have not all arrived, and pauses if they never do', async () => {
    const { t, v, rec } = setup();
    v.list = [trade('t1', 5)];
    v.states.set('0xo1', state(20, 'matched'));
    await rec.pass();
    expect(t.tradeOrder[0]).toMatchObject({ status: 'open', filledSize: 5 });
    expect(t.session[0].status).toBe('running');
    now += 5 * 60_000;
    await rec.pass();
    expect(t.session[0]).toMatchObject({ status: 'paused', statusReason: expect.stringMatching(/^reconcile: the venue matched 20 shares/) });
    expect(t.tradeOrder[0].status).toBe('open');
  });

  it('books a fill that arrived while the engine was down', async () => {
    const { t, v, rec } = setup();
    now = T0 + 9 * 3_600_000;
    v.list = [trade('t1', 20, { tMs: T0 + 5000 })];
    v.states.set('0xo1', state(20, 'matched'));
    await rec.pass();
    expect(t.position[0].shares).toBe(20);
    expect(t.tradeOrder[0].status).toBe('filled');
  });

  describe('an order whose answer was lost', () => {
    const lost = () => setup([order({ externalId: '' })]);

    it('is found again when exactly one order at the venue can be it', async () => {
      const { t, v, rec } = lost();
      v.list = [trade('t1', 20, { orderId: '0xnew' })];
      v.states.set('0xnew', state(20, 'matched', { id: '0xnew' }));
      await rec.pass();
      expect(t.tradeOrder[0].externalId).toBe(''); // the answer may still be on its way
      now += 3 * 60_000;
      await rec.pass();
      await rec.pass();
      expect(t.tradeOrder[0]).toMatchObject({ externalId: '0xnew', status: 'filled' });
      expect(t.venueFill).toHaveLength(1);
    });

    it('is closed when the venue never saw it', async () => {
      const { t, rec } = lost();
      now += 3 * 60_000;
      await rec.pass();
      expect(t.tradeOrder[0].status).toBe('rejected');
      expect(t.session[0].status).toBe('running');
    });

    it('pauses the session when more than one could be it', async () => {
      const { t, v, rec } = lost();
      v.list = [trade('t1', 5, { orderId: '0xa' }), trade('t2', 5, { orderId: '0xb' })];
      now += 3 * 60_000;
      await rec.pass();
      expect(t.session[0].status).toBe('paused');
      expect(t.venueFill).toHaveLength(0);
    });
  });

  it('refuses a fill larger than its order instead of guessing units', async () => {
    const { t, v, rec } = setup();
    v.list = [trade('t1', 20_000_000)];
    v.states.set('0xo1', state(20, 'matched'));
    await rec.pass();
    expect(t.venueFill).toHaveLength(0);
    expect(t.session[0]).toMatchObject({ status: 'paused', statusReason: expect.stringMatching(/more than its order/) });
  });

  it('accepts more shares than asked for when a BUY got a better price', async () => {
    const { t, v, rec } = setup();
    v.list = [trade('t1', 25, { price: 0.4 })];
    v.states.set('0xo1', state(25, 'matched'));
    await rec.pass();
    expect(t.tradeOrder[0]).toMatchObject({ status: 'filled', filledSize: 25 });
    expect(t.session[0].status).toBe('running');
  });

  it('never books a failed settlement, and reports one that was already booked', async () => {
    const first = setup();
    first.v.list = [trade('t1', 20, { failed: true })];
    first.v.states.set('0xo1', state(20, 'matched'));
    await first.rec.pass();
    expect(first.t.venueFill).toHaveLength(0);
    expect(first.t.tradeOrder[0].status).toBe('cancelled');

    const later = setup();
    await later.rec.ingest([trade('t1', 20)]);
    await later.rec.ingest([trade('t1', 20, { failed: true })]);
    expect(later.t.session[0]).toMatchObject({ status: 'paused', statusReason: expect.stringMatching(/failed to settle/) });
    // a person looked and resumed: the same old trade does not pause it again
    later.t.session[0].status = 'running';
    await later.rec.ingest([trade('t1', 20, { failed: true })]);
    expect(later.t.session[0].status).toBe('running');
  });

  it('leaves orders alone that were booked before fills had keys', async () => {
    const { t, v, rec } = setup([order({ status: 'filled', filledSize: 20 })]);
    v.list = [trade('t1', 20)];
    await rec.pass();
    expect(t.venueFill).toHaveLength(0);
  });

  it('pauses when the ledger refuses a fill', async () => {
    const { t, v, rec } = setup();
    t.session[0].cashUsd = 1;
    v.list = [trade('t1', 20)];
    v.states.set('0xo1', state(20, 'matched'));
    await rec.pass();
    expect(t.session[0]).toMatchObject({ status: 'paused', statusReason: expect.stringMatching(/insufficient cash/) });
  });

  it('pulls an order that still works for a session that may not trade', async () => {
    const { t, v, rec } = setup();
    v.states.set('0xo1', state(0, 'live'));
    now += 2 * 60_000;
    await rec.pass();
    expect(v.cancelled).toEqual([]);
    t.session[0].status = 'stopped';
    await rec.pass();
    expect(v.cancelled).toEqual(['0xo1']);
  });

  describe('positions', () => {
    const holding = (wallet: number) => {
      const s = setup([]);
      s.t.position.push({ sessionId: 1n, conditionId: '0xm', outcome: 'YES', shares: 20, closed: false });
      s.v.held = [{ tokenId: 'Y', conditionId: '0xm', shares: wallet, open: true }];
      return s;
    };

    it('pauses the session when the wallet disagrees twice', async () => {
      const { t, rec, alerts, reducers } = holding(12);
      await rec.pass();
      expect(t.session[0].status).toBe('running');
      now += 61_000;
      await rec.pass();
      expect(t.session[0]).toMatchObject({ status: 'paused', statusReason: expect.stringMatching(/wallet holds 12\.00 .* ledger says 20\.00/) });
      expect(alerts).toHaveLength(1);
      now += 61_000;
      await rec.pass();
      expect(reducers.setSessionStatus).toHaveBeenCalledTimes(1);
      expect(alerts).toHaveLength(1);
      // resuming without fixing the difference does not help
      t.session[0].status = 'running';
      now += 61_000;
      await rec.pass();
      expect(t.session[0].status).toBe('paused');
    });

    it('forgives a passing difference and dust', async () => {
      const { t, v, rec } = holding(12);
      await rec.pass();
      v.held[0].shares = 19.95;
      now += 61_000;
      await rec.pass();
      now += 61_000;
      await rec.pass();
      expect(t.session[0].status).toBe('running');
    });

    it('notices a position nobody ordered, and one that is gone', async () => {
      for (const held of [[], [{ tokenId: 'Y', conditionId: '0xm', shares: 20, open: true }, { tokenId: 'Z', conditionId: '0xz', shares: 9, open: true }]]) {
        const { t, v, rec } = holding(20);
        v.held = held;
        await rec.pass();
        now += 61_000;
        await rec.pass();
        expect(t.session[0].status).toBe('paused');
      }
    });

    it('ignores resolved positions and never revives a killed session', async () => {
      const a = holding(12);
      a.v.held[0].open = false;
      const b = holding(12);
      b.t.session[0].status = 'killed';
      for (const x of [a, b]) {
        await x.rec.pass();
        now += 61_000;
        await x.rec.pass();
      }
      expect(a.t.session[0].status).toBe('running');
      expect(b.t.session[0].status).toBe('killed');
    });
  });

  it('starts no trading client while nothing is live', async () => {
    const { t, venue, rec } = setup([]);
    t.session[0].mode = 'paper';
    const spy = vi.spyOn(venue, 'trades');
    await rec.pass();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('placing a live order', () => {
  const live = { ...config.live };
  afterEach(() => {
    Object.assign(config.live, live);
    vi.restoreAllMocks();
  });

  const place = (w: ReturnType<typeof world>, o: Record<string, unknown> = {}) =>
    execute(w.ctx, { session: w.t.session[0], market: w.t.market[0], outcome: 'YES', side: 'BUY', size: 20, limitPrice: 0.5, orderType: 'FAK', postOnly: false, decisionRef: 'd', levels: [], note: 'n', plan: { strategy: 'reaction', targetPrice: 0.7, stopPrice: 0.4, timeStopMs: 0 }, ...o } as any);

  const open = () => {
    Object.assign(config.live, { enabled: true, privateKey: 'k', funder: '0xf', requireReadiness: false });
    now = Date.now();
    return world();
  };

  it('records the order first, then books what the venue reports', async () => {
    const w = open();
    const send = vi.spyOn(polymarket, 'placeOrder').mockImplementation(async () => {
      expect(w.t.tradeOrder).toMatchObject([{ status: 'open', externalId: '', size: 20 }]);
      return { ok: true, externalId: '0xo1', status: 'open', filledSize: 0, avgPrice: 0 };
    });
    vi.spyOn(polymarketLive, 'trades').mockResolvedValue([trade('t1', 20)]);
    vi.spyOn(polymarketLive, 'order').mockResolvedValue(state(20, 'matched'));
    expect(await place(w)).toMatchObject({ filled: 20, avgPrice: 0.5, fee: 0.25, status: 'filled', externalId: '0xo1' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(w.t.position).toHaveLength(1);
    expect(w.reducers.bookFill).not.toHaveBeenCalled();
  });

  it('keeps the cash reserved when the answer is lost', async () => {
    const w = open();
    vi.spyOn(polymarket, 'placeOrder').mockResolvedValue({ ok: false, unknown: true, externalId: '', status: 'open', filledSize: 0, avgPrice: 0, error: 'timeout' } as any);
    expect(await place(w)).toMatchObject({ filled: 0, status: 'open', error: 'timeout' });
    expect(w.t.tradeOrder[0]).toMatchObject({ status: 'open', filledSize: 0, note: 'n | timeout' });
  });

  it('does not sell the same shares twice while a sell is settling', async () => {
    const w = open();
    w.t.position.push({ sessionId: 1n, conditionId: '0xm', outcome: 'YES', shares: 20.456, closed: false });
    w.t.tradeOrder.push(order({ side: 'SELL', size: 15, createdAt: tsFromMs(now) }));
    const send = vi.spyOn(polymarket, 'placeOrder').mockResolvedValue({ ok: false, externalId: '', status: 'rejected', filledSize: 0, avgPrice: 0, error: 'no' });
    await place(w, { side: 'SELL', size: 20.456 });
    expect(send.mock.calls[0][0].size).toBe(5.45);
    w.t.tradeOrder[0].size = 20.46;
    expect(await place(w, { side: 'SELL', size: 20.456 })).toMatchObject({ status: 'rejected', error: expect.stringMatching(/still settling/) });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses resting orders unless the owner switched them on', async () => {
    expect(live.restingOrders).toBe(false);
    const w = open();
    const send = vi.spyOn(polymarket, 'placeOrder');
    for (const o of [{ orderType: 'GTC' }, { orderType: 'GTD' }, { postOnly: true }]) expect(await place(w, o)).toMatchObject({ status: 'rejected', error: expect.stringMatching(/resting orders are off/) });
    expect(send).not.toHaveBeenCalled();
    expect(w.t.tradeOrder).toHaveLength(0);
  });
});

describe('trading client start', () => {
  it('recovers from a failed start, backing off and saying why', async () => {
    let t = 0;
    let up = false;
    const connect = vi.fn(async () => {
      if (!up) throw new Error('venue down, key deadbeef');
      return 'client';
    });
    const c = new LazyClient(connect, { baseMs: 1000, maxMs: 3000, redact: () => 'deadbeef' }, () => t);
    await expect(Promise.all([c.get(), c.get()])).rejects.toThrow(/venue down/);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(c.status()).toEqual({ state: 'failed', error: 'venue down, key [redacted]', failures: 1 });
    await expect(c.get()).rejects.toThrow(/next try in 1 s/);
    expect(connect).toHaveBeenCalledTimes(1);
    t = 1000;
    await expect(c.get()).rejects.toThrow();
    t = 2999;
    await expect(c.get()).rejects.toThrow(/next try/);
    up = true;
    t = 3000;
    expect(await c.get()).toBe('client');
    expect(c.status().state).toBe('ready');
    c.reset('key revoked');
    expect(c.status()).toMatchObject({ state: 'failed', error: 'key revoked' });
    expect(await c.get()).toBe('client');
    expect(connect).toHaveBeenCalledTimes(4);
  });

  it('knows a refusal from a lost answer', () => {
    expect([400, 401, 403, 429].every(status => isRefusal({ status }))).toBe(true);
    expect([408, 500, 503, undefined].some(status => isRefusal({ status }))).toBe(false);
  });
});

describe('venue messages', () => {
  const raw = {
    event_type: 'trade', id: 't1', taker_order_id: '0xtaker', asset_id: 'Y', side: 'BUY', size: '10', price: '0.55', status: 'MATCHED', match_time: '1766318400',
    maker_orders: [
      { order_id: '0xa', matched_amount: '4', price: '0.5', asset_id: 'Y' },
      { order_id: '0xb', matched_amount: '6', price: '0.45', asset_id: 'N' },
    ],
  };

  it('splits a trade into one fill per order, with the price each side pays', () => {
    const t = parseTrade(raw)!;
    expect(t).toMatchObject({ id: 't1', tokenId: 'Y', side: 'BUY', failed: false, tMs: 1766318400000 });
    expect(t.fills.map(f => [f.orderId, f.maker])).toEqual([['0xa', true], ['0xb', true], ['0xtaker', false]]);
    // the NO maker at 0.45 is matched by minting: the taker pays 0.55 for YES
    expect(t.fills[2].legs[0]).toEqual({ shares: 4, price: 0.5 });
    expect(t.fills[2].legs[1].price).toBeCloseTo(0.55, 9);
    expect(t.fills[1].legs).toEqual([{ shares: 6, price: 0.45 }]);
  });

  it('falls back to the trade price when the maker list does not add up', () => {
    expect(parseTrade({ ...raw, maker_orders: raw.maker_orders.slice(0, 1) })!.fills.at(-1)!.legs).toEqual([{ shares: 10, price: 0.55 }]);
  });

  it('reads both status spellings and drops what it cannot read', () => {
    expect(parseTrade({ ...raw, status: 'TRADE_STATUS_FAILED' })!.failed).toBe(true);
    expect(parseTrade({ ...raw, status: 'RETRYING' })!.failed).toBe(false);
    for (const bad of [{ size: 'x' }, { size: '0' }, { price: '1.5' }, { id: '' }, { maker_orders: [{ order_id: '0xa', matched_amount: '-1', price: '0.5' }] }]) expect(parseTrade({ ...raw, ...bad })).toBeUndefined();
    const st = (status: string) => parseOrderState({ id: 'o', asset_id: 'Y', side: 'SELL', size_matched: '3', status }).state;
    expect(['LIVE', 'DELAYED', 'MATCHED', 'CANCELED', 'CANCELED_MARKET_RESOLVED', 'INVALID'].map(st)).toEqual(['live', 'live', 'matched', 'cancelled', 'cancelled', 'cancelled']);
  });
});
