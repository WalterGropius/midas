// Live orders that rest on the book, against a pretend venue: what lets one be
// placed, how it is filled, and everything that takes it down again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { restingSection } from '../src/report/resting';
import { execute, RESTING_MAX_AGE_MIN } from '../src/trade/executor';
import { Reconciler } from '../src/trade/reconcile';
import { restingBlock } from '../src/trade/resting';
import { tsFromMs } from '../src/util/time';
import { gtdExpiration, parseTrade, polymarket, polymarketLive } from '../src/venues/polymarket';
import { clock, fakeVenue, order, state, T0, trade, world } from './helpers/live-world';

const gate = vi.hoisted(() => ({ ready: true }));
vi.mock('../src/trade/readiness', () => ({ readiness: () => ({ ready: gate.ready, reasons: gate.ready ? [] : ['12/300 resolved markets'] }) }));

const MIN = 60_000;
const today = () => Math.floor(clock.now / 86_400_000);
const liveConfig = { ...config.live };

/** A ledger in which every condition is met. */
function meet(t: ReturnType<typeof world>['t']) {
  for (let i = 1; i <= 15; i++) {
    const utcDay = today() - i;
    t.reconcileDay.push({ key: `${utcDay}:1`, sessionId: 1n, utcDay, checks: 50, mismatches: 0, venueFills: 5 });
    for (let k = 0; k < 5; k++) t.venueFill.push({ key: `old${i}:${k}`, sessionId: 1n, orderRef: 'old', tradeId: 'x', shares: 1, price: 0.5, fee: 0, bookedAt: tsFromMs(utcDay * 86_400_000 + 1) });
  }
  for (let d = 1; d <= 25; d++) {
    for (let k = 0; k < 24; k++) t.shadowQuoteDay.push({ key: `${d}:${k}`, utcDay: today() - d, policy: 'pull-a', conditionId: `0xs${k}`, rewardUsd: 1, fillPnlUsd: 0, inventoryMarkUsd: 0, minutesQuoted: 1440 });
  }
  for (let k = 0; k < 24; k++) t.shadowQuote.push({ ref: `q${k}`, conditionId: `0xs${k}`, eventId: `e${k}` });
}

const setup = (orders: any[] = []) => {
  const w = world();
  meet(w.t);
  w.t.tradeOrder.push(...orders);
  const f = fakeVenue();
  return { ...w, ...f, rec: new Reconciler(w.ctx, f.venue, () => clock.now) };
};

beforeEach(() => {
  clock.now = T0;
  gate.ready = true;
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  Object.assign(config.live, { enabled: true, privateKey: 'k', funder: '0xf', restingOrders: true });
});
afterEach(() => {
  Object.assign(config.live, liveConfig);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('may a live order rest', () => {
  it('needs the switch and every condition, on a venue whose fills are read back', () => {
    const { t, ctx } = setup();
    expect(restingBlock(ctx, '0xm')).toBeUndefined();
    expect(restingBlock(ctx, 'kalshi:X')).toMatch(/only reconciled on Polymarket/);
    config.live.restingOrders = false;
    expect(restingBlock(ctx, '0xm')).toMatch(/are off/);
    config.live.restingOrders = true;
    gate.ready = false;
    expect(restingBlock(ctx, '0xm')).toMatch(/12\/300 resolved markets/);
    gate.ready = true;
    t.reconcileDay.push({ key: `${today()}:2`, sessionId: 2n, utcDay: today(), checks: 9, mismatches: 1, venueFills: 0 });
    expect(restingBlock(ctx, '0xm')).toMatch(/0\/14 clean days/);
  });

  it('is off by default', () => expect(liveConfig.restingOrders).toBe(false));

  it('refuses when the ledger is empty or cannot be read', () => {
    expect(restingBlock(world().ctx, '0xm')).toMatch(/0\/14 clean days.*no shadow results/);
    expect(restingBlock({ conn: { db: {} } } as any, '0xm')).toMatch(/could not be read/);
  });

  it('counts a fill once although two processes reported it', () => {
    const { t, ctx } = setup();
    t.venueFill.splice(0, 20);
    expect(restingBlock(ctx, '0xm')).toMatch(/55\/60 venue fills/);
  });

  it('treats markets of unknown event as one cluster', () => {
    const { t, ctx } = setup();
    t.shadowQuote.length = 0;
    expect(restingBlock(ctx, '0xm')).toMatch(/insufficient data, 600 market-days, 1 events/);
  });

  it('is reported condition by condition', () => {
    const lines = restingSection.render(restingSection.build(setup().ctx.conn, clock.now));
    expect(lines).toHaveLength(4);
    expect(lines.slice(0, 3).every(l => l.startsWith('  met '))).toBe(true);
    gate.ready = false;
    expect(restingSection.render(restingSection.build(world().ctx.conn, clock.now)).slice(0, 3).every(l => l.startsWith('  not met'))).toBe(true);
  });
});

describe('placing one', () => {
  const place = (w: { ctx: any; t: any }, o: Record<string, unknown> = {}) =>
    execute(w.ctx, { session: w.t.session[0], market: w.t.market[0], outcome: 'YES', side: 'BUY', size: 20, limitPrice: 0.5, orderType: 'GTC', postOnly: true, decisionRef: 'd', levels: [], note: 'n', plan: { strategy: 'value', targetPrice: 0.7, stopPrice: 0, timeStopMs: 0 }, ...o } as any);
  const venue = (then: 'live' | 'cancelled' = 'live') => {
    vi.spyOn(polymarketLive, 'trades').mockResolvedValue([]);
    vi.spyOn(polymarketLive, 'order').mockResolvedValue(state(0, then));
    return vi.spyOn(polymarket, 'placeOrder').mockResolvedValue({ ok: true, externalId: '0xo1', status: 'open', filledSize: 0, avgPrice: 0 });
  };

  it('sends it post-only with an end the venue enforces, and leaves the row open', async () => {
    const w = setup();
    const send = venue();
    expect(await place(w)).toMatchObject({ status: 'open', filled: 0, externalId: '0xo1' });
    expect(send.mock.calls[0][0]).toMatchObject({ orderType: 'GTD', postOnly: true, price: 0.5, size: 20, expiresAtMs: T0 + RESTING_MAX_AGE_MIN * MIN });
    expect(w.t.tradeOrder).toMatchObject([{ status: 'open', externalId: '0xo1', size: 20, filledSize: 0, strategy: 'value' }]);
    expect(w.t.session[0].cashUsd).toBe(100);
  });

  it('refuses it as soon as one condition fails, whatever the order is called', async () => {
    const w = setup();
    const send = venue();
    gate.ready = false;
    config.live.requireReadiness = false; // even where taker orders are allowed
    for (const o of [{}, { orderType: 'GTD', postOnly: false }, { orderType: 'FAK', postOnly: true }]) expect(await place(w, o)).toMatchObject({ status: 'rejected', error: expect.stringMatching(/not allowed yet/) });
    expect(send).not.toHaveBeenCalled();
    venue('cancelled');
    expect(await place(w, { orderType: 'FAK', postOnly: false })).not.toMatchObject({ status: 'rejected' });
  });

  it('takes our own bid down before an exit, and sells even if it cannot', async () => {
    for (const cancel of [async () => undefined, async () => Promise.reject(new Error('venue says no'))]) {
      const w = setup([order({ createdAt: tsFromMs(T0) })]);
      gate.ready = false; // an exit needs none of the conditions
      w.t.position.push({ sessionId: 1n, conditionId: '0xm', outcome: 'YES', shares: 10, closed: false });
      const steps: string[] = [];
      vi.spyOn(polymarketLive, 'cancel').mockImplementation(async id => (steps.push(`cancel ${id}`), cancel()));
      venue('cancelled').mockImplementation(async o => (steps.push(`${o.side} ${o.orderType}`), { ok: true, externalId: '0xo2', status: 'open', filledSize: 0, avgPrice: 0 }));
      await place(w, { side: 'SELL', size: 10, orderType: 'FAK', postOnly: false });
      expect(steps.slice(0, 2)).toEqual(['cancel 0xo1', 'SELL FAK']);
      vi.restoreAllMocks();
    }
  });

  it('writes an end the venue accepts', () => {
    // pulled a minute before the stated time, refused under three minutes
    expect(gtdExpiration(T0 + 360 * MIN, T0)).toBe(T0 / 1000 + 361 * 60);
    expect(gtdExpiration(T0, T0)).toBeGreaterThanOrEqual(T0 / 1000 + 180);
  });
});

describe('looking after one', () => {
  const HOUR = 60 * MIN;

  it('books partial fills as they come, free of fee, and finishes with the last', async () => {
    const { t, v, rec } = setup([order()]);
    v.states.set('0xo1', state(0, 'live'));
    clock.now += HOUR;
    await rec.pass();
    expect(t.tradeOrder[0]).toMatchObject({ status: 'open', filledSize: 0 });
    v.list.push(trade('t1', 5, { maker: true, side: 'SELL', tMs: clock.now }));
    v.states.set('0xo1', state(5, 'live'));
    await rec.pass();
    clock.now += HOUR;
    v.list.push(trade('t2', 15, { maker: true, side: 'SELL', tMs: clock.now }));
    v.states.set('0xo1', state(20, 'matched'));
    expect(t.tradeOrder[0]).toMatchObject({ status: 'open', filledSize: 5 });
    await rec.pass();
    expect(t.tradeOrder[0]).toMatchObject({ status: 'filled', filledSize: 20, feeUsd: 0 });
    expect(t.session[0]).toMatchObject({ status: 'running', cashUsd: 90 });
    expect(v.cancelled).toEqual([]);
  });

  it('gives a late fill time to appear in the trades, however old the order is', async () => {
    const { t, v, rec } = setup([order()]);
    clock.now += 3 * HOUR;
    v.states.set('0xo1', state(5, 'live')); // matched between our two questions
    await rec.pass();
    expect(t.session[0].status).toBe('running');
    clock.now += 3 * MIN;
    await rec.pass();
    expect(t.session[0]).toMatchObject({ status: 'paused', statusReason: expect.stringMatching(/its trades cover 0/) });
  });

  const takenDown: [string, RegExp, (w: ReturnType<typeof setup>) => void][] = [
    ['it is old', /expired/, () => void (clock.now += RESTING_MAX_AGE_MIN * MIN)],
    ['of a global halt', /global halt/, w => void w.t.globalFlag.push({ key: 'halt_all', value: 'true' })],
    ['the session was paused', /session paused/, w => void (w.t.session[0].status = 'paused')],
    ['the approval was revoked', /not approved/, w => void (w.t.session[0].liveApproved = false)],
    ['live trading was switched off', /MIDAS_LIVE_TRADING/, () => void (config.live.enabled = false)],
    ['resting orders were switched off', /are off/, () => void (config.live.restingOrders = false)],
    ['a condition no longer holds', /12\/300/, () => void (gate.ready = false)],
    ['the market stopped trading', /market not active/, w => void (w.t.market[0].active = false)],
  ];
  it.each(takenDown)('takes it down because %s', async (_name, why, change) => {
    const w = setup([order()]);
    w.v.states.set('0xo1', state(0, 'live'));
    clock.now += 2 * MIN;
    await w.rec.pass();
    expect(w.v.cancelled).toEqual([]);
    change(w);
    await w.rec.pass();
    expect(w.v.cancelled).toEqual(['0xo1']);
    w.v.states.set('0xo1', state(0, 'cancelled'));
    await w.rec.pass();
    expect(w.t.tradeOrder[0]).toMatchObject({ status: 'cancelled', note: expect.stringMatching(why) });
  });

  it('carries a halt to every order although one cancel fails and trades cannot be read', async () => {
    const w = setup([order(), order({ ref: 'ord_2', externalId: '0xo2' })]);
    w.t.globalFlag.push({ key: 'halt_all', value: 'true' });
    w.venue.trades = async () => Promise.reject(new Error('trades are down'));
    const asked: string[] = [];
    w.venue.cancel = async id => {
      asked.push(id);
      if (id === '0xo1') throw new Error('no');
    };
    await expect(w.rec.pass()).rejects.toThrow(/trades are down/);
    expect(asked).toEqual(['0xo1', '0xo2']);
  });

  it('keeps the cash of an order the venue lists although one answer about it is missing', async () => {
    const { t, v, rec } = setup([order()]);
    clock.now += HOUR;
    v.resting = [state(0, 'live')];
    await rec.pass();
    expect(t.tradeOrder[0].status).toBe('open');
    v.resting = [];
    await rec.pass();
    expect(t.tradeOrder[0].status).toBe('cancelled');
  });

  it('finds an order again after a restart, also when it filled as a maker meanwhile', async () => {
    const { t, v, rec } = setup([order({ externalId: '' })]);
    clock.now += HOUR;
    const raw = (own: string) => ({
      id: 't1', taker_order_id: '0xt', asset_id: 'Y', side: 'SELL', size: '20', price: '0.5', status: 'CONFIRMED', match_time: String(T0 / 1000 + 60),
      maker_orders: [{ order_id: '0xnew', maker_address: own, matched_amount: '20', price: '0.5', asset_id: 'Y' }],
    });
    // the same trade seen by a wallet that had no part in it explains nothing
    expect(parseTrade(raw('0xsomebody'), '0xF')!.fills[0].own).toBe(false);
    v.list = [parseTrade(raw('0xf'), '0xF')!];
    v.states.set('0xnew', state(20, 'matched', { id: '0xnew' }));
    await rec.pass();
    await rec.pass();
    expect(t.tradeOrder[0]).toMatchObject({ externalId: '0xnew', status: 'filled', filledSize: 20 });
    expect(t.session[0].status).toBe('running');
  });

  it('lets no order work that the ledger does not know', async () => {
    const { t, v, rec } = setup();
    v.resting = [state(0, 'live', { id: '0xstray' })];
    await rec.pass();
    expect(v.cancelled).toEqual([]); // an order placed a moment ago looks the same
    clock.now += 61_000;
    await rec.pass();
    expect(v.cancelled).toEqual(['0xstray']);
    expect(t.session[0]).toMatchObject({ status: 'paused', statusReason: expect.stringMatching(/ledger does not know/) });
  });

  it('books fills and carries a halt although the list of open orders cannot be read', async () => {
    const { t, v, venue, rec } = setup([order(), order({ ref: 'ord_2', externalId: '0xo2' })]);
    v.list = [trade('t1', 20)];
    v.states.set('0xo1', state(20, 'matched')).set('0xo2', state(0, 'live', { id: '0xo2' }));
    venue.openOrders = async () => Promise.reject(new Error('503'));
    t.globalFlag.push({ key: 'halt_all', value: 'true' });
    await expect(rec.pass()).rejects.toThrow('503');
    expect(t.venueFill.filter(f => f.orderRef === 'ord_1')).toHaveLength(1);
    expect(t.tradeOrder[0].status).toBe('filled');
    expect(v.cancelled).toEqual(['0xo2']);
  });

  it('cancels every unknown order on a halt although one of them refuses', async () => {
    const { t, venue, rec } = setup();
    t.globalFlag.push({ key: 'halt_all', value: 'true' });
    venue.openOrders = async () => [state(0, 'live', { id: 'A' }), state(0, 'live', { id: 'B' })];
    const asked: string[] = [];
    venue.cancel = async id => void (asked.push(id), id === 'A' && (await Promise.reject(new Error('no'))));
    await expect(rec.pass()).rejects.toThrow('no');
    expect(asked).toEqual(['A', 'B']);
  });

  it('notices a halt without waiting for the next round', async () => {
    vi.useRealTimers();
    const w = setup([order()]);
    w.v.states.set('0xo1', state(0, 'live'));
    const stop = w.rec.start(3600);
    await vi.waitFor(() => expect(w.v.on).toBeDefined());
    w.set('globalFlag', { key: 'halt_all', value: 'true' });
    await vi.waitFor(() => expect(w.v.cancelled).toEqual(['0xo1']), { timeout: 3000 });
    stop();
  });
});

describe('the reconciliation record', () => {
  const todays = (t: any) => t.reconcileDay.filter((r: any) => r.utcDay === today()).map(({ checks, mismatches, venueFills }: any) => ({ checks, mismatches, venueFills }));

  it('counts finished orders, compared positions and booked fills', async () => {
    const { t, v, rec } = setup([order()]);
    v.list = [trade('t1', 20)];
    v.states.set('0xo1', state(20, 'matched'));
    v.held = [{ tokenId: 'Y', conditionId: '0xm', shares: 20, open: true }];
    await rec.pass();
    expect(todays(t)).toEqual([{ checks: 1, mismatches: 0, venueFills: 1 }]);
    clock.now += 5 * MIN;
    await rec.pass();
    expect(todays(t)).toEqual([{ checks: 2, mismatches: 0, venueFills: 1 }]);
  });

  it('counts nothing when there is nothing to compare', async () => {
    const { t, rec } = setup();
    await rec.pass();
    expect(todays(t)).toEqual([]);
  });

  it('counts every mismatch, also while the session is already paused', async () => {
    const { t, v, rec } = setup();
    t.position.push({ sessionId: 1n, conditionId: '0xm', outcome: 'YES', shares: 20, closed: false });
    v.held = [{ tokenId: 'Y', conditionId: '0xm', shares: 12, open: true }];
    for (let i = 0; i < 3; i++) {
      await rec.pass();
      clock.now += 61_000;
    }
    expect(todays(t)).toEqual([{ checks: 2, mismatches: 2, venueFills: 0 }]);
  });

  it('keeps a count that could not be written', async () => {
    const { t, v, rec, reducers } = setup([order()]);
    v.list = [trade('t1', 20)];
    v.states.set('0xo1', state(20, 'matched'));
    const write = reducers.recordReconcileChecks;
    reducers.recordReconcileChecks = async () => Promise.reject(new Error('gone'));
    await rec.pass();
    reducers.recordReconcileChecks = write;
    await rec.pass();
    expect(todays(t)).toEqual([{ checks: 1, mismatches: 0, venueFills: 1 }]);
  });
});
