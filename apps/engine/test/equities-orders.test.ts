// The life of an equity order, against the real Alpaca client and a broker that
// lives in memory. What has to hold: one signal is one purchase however often
// the engine retries or restarts, every exit rule sells what is held and no
// more, and without a broker the same rules leave the same kind of record.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, equityPositions, EQUITY_EXECUTION_DEFAULTS, type DailyBar } from '@midas/core';
import type { EquityOrder, EquityOrderInput } from '@midas/stdb-bindings/types';
import { config } from '../src/config';
import { AlpacaClient, OrderRefused, orderStatus } from '../src/equities/alpaca';
import type { FetchLike } from '../src/equities/http';
import { advanceEquityOrders, equityOrders, equityLinks, equityOrdersDue, equityScan } from '../src/equities/run';
import { msFromTs, tsFromMs } from '../src/util/time';

const prices = vi.hoisted(() => ({ load: (_t: string): unknown[] => [] }));
vi.mock('../src/equities/prices', () => ({ fetchDailyBars: async (t: string) => prices.load(t) }));

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 5); // a Monday
/** n-th weekday session; negative n lies before T0 */
const session = (n: number) => T0 + (Math.floor(n / 5) * 7 + (((n % 5) + 5) % 5)) * DAY_MS;
/** shortly after the bar of session n became visible */
const after = (n: number) => session(n) + DAY_MS + HOUR;

const bar = (n: number, close: number, o: Partial<DailyBar> = {}): DailyBar => ({ tMs: session(n), open: close, high: close * 1.01, low: close * 0.99, close, volume: 1_000_000, ...o });
/** Sessions −40…−1 around $50 with 1–2% daily moves, then `rest` from session 0 on. */
const history = (rest: DailyBar[] = []) => [...Array.from({ length: 40 }, (_, i) => bar(i - 40, i % 2 ? 50 : 49)), ...rest];
const flat = (from: number, to: number, close = 50) => Array.from({ length: to - from + 1 }, (_, i) => bar(from + i, close));

const FINAL = ['filled', 'cancelled', 'rejected', 'expired'];
const STATUSES = ['pending', 'submitted', 'partial', ...FINAL];

/** Context with the tables the order loop reads and `upsertEquityOrders` as the module implements it. */
function world() {
  const clock = { now: after(-1) };
  const orders = new Map<string, EquityOrder>();
  const signals: any[] = [];
  const links: any[] = [];
  const log: string[] = [];
  const upsertEquityOrders = async ({ orders: batch }: { orders: EquityOrderInput[] }) => {
    for (const o of batch) {
      if (!(o.qty > 0) || (o.mode !== 'paper' && o.mode !== 'sim') || !STATUSES.includes(o.status)) throw new Error(`bad order ${o.ref}`);
      const now = tsFromMs(clock.now);
      const closedAt = FINAL.includes(o.status) ? now : undefined;
      const old = orders.get(o.ref);
      if (!old) {
        orders.set(o.ref, { ...o, submittedAt: now, closedAt, updatedAt: now, sessionId: 0n });
        continue;
      }
      if (FINAL.includes(old.status)) continue;
      const newer = o.filledQty >= old.filledQty;
      const advanced = STATUSES.indexOf(o.status) >= STATUSES.indexOf(old.status);
      orders.set(o.ref, {
        ...old,
        status: advanced ? o.status : old.status,
        brokerOrderId: o.brokerOrderId || old.brokerOrderId,
        filledQty: newer ? o.filledQty : old.filledQty,
        filledAvgPrice: newer ? o.filledAvgPrice : old.filledAvgPrice,
        feeUsd: newer ? o.feeUsd : old.feeUsd,
        exitReason: o.exitReason || old.exitReason,
        closedAt,
        updatedAt: now,
      });
    }
  };
  const signal = (ticker: string, o: Record<string, unknown> = {}) => {
    const s = { id: BigInt(signals.length + 1), ref: `supply:${ticker}:${new Date(clock.now).toISOString().slice(0, 10)}`, strategy: 'supply', ticker, direction: 1, horizonDays: 5, score: 0.08, sizeUsd: 500, stopPrice: 0, reasons: [], orderId: '', createdAt: tsFromMs(clock.now), ...o };
    signals.push(s);
    return s.ref as string;
  };
  const ctx: any = {
    conn: {
      db: {
        equityOrder: { iter: () => orders.values(), ref: { find: (r: string) => orders.get(r) } },
        equitySignal: { iter: () => signals },
        equityLink: { iter: () => links },
      },
      reducers: {
        upsertEquityOrders,
        insertEquitySignals: async ({ signals: rows }: any) => {
          for (const r of rows) if (!signals.some(s => s.ref === r.ref)) signals.push({ ...r, id: BigInt(signals.length + 1), createdAt: tsFromMs(clock.now) });
        },
      },
    },
    activity: (a: { message: string }) => log.push(a.message),
  };
  return { clock, ctx, orders, signals, links, signal, log, row: (ref: string) => orders.get(ref)! };
}

/** Alpaca's paper account, as far as the client can see it. */
function paperAccount() {
  const orders = new Map<string, any>();
  const held = new Map<string, number>();
  const calls: string[] = [];
  /** what goes wrong with the next POSTs: 'lost' = accepted, but the answer never arrives */
  const trouble: ('lost' | 'down' | 'refused')[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${u.origin}${u.pathname}`);
    const reply = (status: number, body: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v2/positions') return reply(200, [...held].filter(([, q]) => q !== 0).map(([symbol, qty]) => ({ symbol, qty: String(qty) })));
    if (u.pathname === '/v2/orders:by_client_order_id') {
      const o = orders.get(u.searchParams.get('client_order_id')!);
      return o ? reply(200, o) : reply(404, { message: 'order not found' });
    }
    if (method !== 'POST') return reply(405, {});
    const fault = trouble.shift();
    if (fault === 'down') return reply(503, { message: 'unavailable' });
    if (fault === 'refused') return reply(403, { message: 'insufficient buying power' });
    const b = JSON.parse(String(init?.body));
    if (orders.has(b.client_order_id)) return reply(422, { message: 'client_order_id must be unique' });
    const o = { ...b, id: `alp-${orders.size + 1}`, status: 'accepted', filled_qty: '0', filled_avg_price: null };
    orders.set(b.client_order_id, o);
    if (fault === 'lost') throw new Error('socket hang up');
    return reply(200, o);
  };
  return {
    orders,
    held,
    calls,
    trouble,
    posts: () => calls.filter(c => c.startsWith('POST')).length,
    client: () => new AlpacaClient({ keyId: 'test-id', secretKey: 'test-secret', fetch: fetchFn }),
    fill(ref: string, qty: number, price: number, status = 'filled') {
      const o = orders.get(ref);
      const before = Number(o.filled_qty);
      Object.assign(o, { status, filled_qty: String(qty), filled_avg_price: String(price) });
      held.set(o.symbol, (held.get(o.symbol) ?? 0) + (o.side === 'buy' ? 1 : -1) * (qty - before));
    },
  };
}

type World = ReturnType<typeof world>;
const pass = (w: World, bars: Record<string, DailyBar[]>, broker?: AlpacaClient, send = true) =>
  advanceEquityOrders(w.ctx, { broker, send, now: w.clock.now, bars: async t => bars[t] ?? [] });

const saved = { ...config.equities };
beforeEach(() => void Object.assign(config.equities, { equityUsd: 10_000 }));
afterEach(() => {
  Object.assign(config.equities, saved);
  prices.load = () => [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('reading filings', () => {
  it('keeps the names that wait for a person, those of the newer 10-Q too', async () => {
    const day = Date.UTC(2026, 9, 1);
    const recent = { form: ['10-Q', '10-K'], accessionNumber: ['0000000001-26-000002', '0000000001-26-000001'], filingDate: ['2026-10-01', '2026-03-01'], reportDate: ['', ''], primaryDocument: ['q.htm', 'k.htm'] };
    const pages: Record<string, string> = {
      'company_tickers.json': JSON.stringify({ 0: { cik_str: 1, ticker: 'SWKS', title: 'Skyworks' }, 1: { cik_str: 2, ticker: 'AAPL', title: 'Apple Inc.' } }),
      'CIK0000000001.json': JSON.stringify({ cik: 1, filings: { recent } }),
      'k.htm': '<p>Sales to Apple accounted for 60% of our revenue. Sales to Oldco Systems accounted for 12% of our revenue.</p>',
      'q.htm': '<p>Sales to Oldco Systems accounted for 14% of our revenue. Sales to Newco Systems accounted for 20% of our revenue.</p>',
      'cik-lookup-data.txt': '',
    };
    vi.stubGlobal('fetch', async (url: string) => new Response(pages[Object.keys(pages).find(k => url.endsWith(k))!]));
    Object.assign(config.equities, { suppliers: ['SWKS'], secUserAgent: 'test' });
    const rows: any[] = [];
    const ctx: any = { conn: { reducers: { upsertEquityLinks: async ({ links }: any) => void rows.push(...links) } } };
    expect(await equityLinks(ctx, {} as never, {})).toMatchObject({ result: { links: 1, unresolved: 2 } });
    expect(rows.map(r => [r.customer, r.customerName, r.revenueShare, r.source])).toEqual([
      ['AAPL', 'Apple', 0.6, '0000000001-26-000001'],
      ['', 'Oldco Systems', 0.12, '0000000001-26-000001'],
      ['', 'Newco Systems', 0.2, '0000000001-26-000002'],
    ]);
    // dated by its own filing, so a replay cannot see it before that
    expect(msFromTs(rows[2].asOf)).toBe(day + DAY_MS);
  });
});

describe('Alpaca answers', () => {
  it('maps every documented order state', () => {
    const of = (status: string, filled_qty = '0') => orderStatus({ status, filled_qty });
    for (const s of ['new', 'accepted', 'pending_new', 'accepted_for_bidding', 'stopped', 'suspended', 'calculated', 'pending_cancel', 'pending_replace', 'done_for_day']) {
      expect(of(s)).toBe('submitted');
      expect(of(s, '3')).toBe('partial');
    }
    expect(of('partially_filled', '3')).toBe('partial');
    expect(of('filled', '5')).toBe('filled');
    expect(of('canceled', '3')).toBe('cancelled');
    expect(of('replaced')).toBe('cancelled');
    expect(of('expired')).toBe('expired');
    expect(of('rejected')).toBe('rejected');
  });

  it('tells a refusal from no answer', async () => {
    const order = { symbol: 'SWKS', qty: 1, side: 'buy' as const, type: 'market' as const };
    const p = paperAccount();
    p.trouble.push('refused', 'down');
    await expect(p.client().submitOrderOnce({ ...order, clientOrderId: 'a' })).rejects.toBeInstanceOf(OrderRefused);
    const down = p.client().submitOrderOnce({ ...order, clientOrderId: 'b' });
    await expect(down).rejects.toMatchObject({ status: 503 });
    await expect(down).rejects.not.toBeInstanceOf(OrderRefused);
  });
});

describe('paper orders', () => {
  it('submits once under retries, even when the answer to the first try is lost', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    p.trouble.push('lost');
    const bars = { SWKS: history() };
    expect(await pass(w, bars, p.client())).toMatchObject({ mode: 'paper', entries: 1 });
    // the row was written before anything was sent, so the attempt is on record
    expect(w.row(`${ref}:entry`)).toMatchObject({ status: 'pending', mode: 'paper', side: 'BUY', symbol: 'SWKS', qty: 10, brokerOrderId: '' });

    for (let i = 0; i < 3; i++) await pass(w, bars, p.client());
    expect(p.posts()).toBe(1);
    expect(p.orders.get(`${ref}:entry`)).toMatchObject({ symbol: 'SWKS', qty: '10', side: 'buy', type: 'market', time_in_force: 'day' });
    expect(w.row(`${ref}:entry`)).toMatchObject({ status: 'submitted', brokerOrderId: 'alp-1' });
    expect(p.calls.every(c => c.includes(' https://paper-api.alpaca.markets/'))).toBe(true);
  });

  it('picks up an order written before a crash, with the size on record', async () => {
    const w = world();
    const p = paperAccount();
    const signalRef = w.signal('SWKS');
    // the process died between writing the row and sending it
    await w.ctx.conn.reducers.upsertEquityOrders({ orders: [{ ref: `${signalRef}:entry`, signalRef, symbol: 'SWKS', side: 'BUY', qty: 7, mode: 'paper', status: 'pending', brokerOrderId: '', filledQty: 0, filledAvgPrice: 0, feeUsd: 0, exitReason: '' }] });
    w.clock.now += 2 * HOUR;
    await pass(w, { SWKS: history() }, p.client());
    expect(p.orders.get(`${signalRef}:entry`)).toMatchObject({ qty: '7' });
    expect(w.orders.size).toBe(1);
    // … and a restart while it works at the broker only reads
    p.fill(`${signalRef}:entry`, 7, 50.1);
    await pass(w, { SWKS: history() }, p.client());
    expect(w.row(`${signalRef}:entry`)).toMatchObject({ status: 'filled', filledQty: 7, filledAvgPrice: 50.1 });
    expect(p.posts()).toBe(1);
  });

  it('drops an entry the broker never got once its open has passed', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    p.trouble.push('down', 'down');
    await pass(w, { SWKS: history() }, p.client());
    w.clock.now += HOUR;
    await pass(w, { SWKS: history() }, p.client());
    expect(w.row(`${ref}:entry`).status).toBe('pending');
    w.clock.now += DAY_MS;
    await pass(w, { SWKS: history() }, p.client());
    expect(w.row(`${ref}:entry`).status).toBe('expired');
    expect(p.orders.size).toBe(0);
  });

  it('records a refusal and does not repeat it', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    p.trouble.push('refused');
    await pass(w, { SWKS: history() }, p.client());
    await pass(w, { SWKS: history() }, p.client());
    expect(w.row(`${ref}:entry`)).toMatchObject({ status: 'rejected', filledQty: 0 });
    expect(p.posts()).toBe(1);
  });

  it('follows a partial fill and later sells only what was bought', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    await pass(w, { SWKS: history() }, p.client());
    p.fill(`${ref}:entry`, 4, 50.2, 'partially_filled');
    w.clock.now = after(0) - 8 * HOUR;
    await pass(w, { SWKS: history() }, p.client());
    expect(w.row(`${ref}:entry`)).toMatchObject({ status: 'partial', filledQty: 4, filledAvgPrice: 50.2 });
    expect(w.row(`${ref}:entry`).feeUsd).toBeCloseTo((4 * 50.2 * EQUITY_EXECUTION_DEFAULTS.feeBps) / 10_000);

    // the day order dies at the close with 4 of 10 shares bought
    p.orders.get(`${ref}:entry`).status = 'canceled';
    const bars = { SWKS: history(flat(0, 4)) };
    w.clock.now = after(4);
    await pass(w, bars, p.client());
    expect(w.row(`${ref}:entry`)).toMatchObject({ status: 'cancelled', filledQty: 4 });
    expect(w.row(`${ref}:exit`)).toMatchObject({ side: 'SELL', qty: 4, exitReason: 'horizon', status: 'submitted' });
    expect(p.orders.get(`${ref}:exit`)).toMatchObject({ side: 'sell', qty: '4' });
  });

  it('repeats an unfinished exit the next day for the rest only', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    await pass(w, { SWKS: history() }, p.client());
    p.fill(`${ref}:entry`, 10, 50);
    const bars = { SWKS: history(flat(0, 6)) };
    w.clock.now = after(4);
    await pass(w, bars, p.client());
    p.fill(`${ref}:exit`, 6, 51, 'canceled');
    w.clock.now += 14 * HOUR;
    await pass(w, bars, p.client());
    expect(w.orders.has(`${ref}:exit:2`)).toBe(false);
    w.clock.now += DAY_MS;
    await pass(w, bars, p.client());
    expect(w.row(`${ref}:exit:2`)).toMatchObject({ qty: 4, exitReason: 'horizon' });
    p.fill(`${ref}:exit:2`, 4, 52);
    await pass(w, bars, p.client());
    const [trip] = equityPositions([...w.orders.values()].map(o => ({ ...o, submittedMs: msFromTs(o.submittedAt) })));
    expect(trip).toMatchObject({ live: false, openQty: 0 });
    expect(trip.cashUsd).toBeCloseTo(6 * 51 + 4 * 52 - 500 - (6 * 51 + 4 * 52 + 500) / 10_000);
    expect(p.held.get('SWKS')).toBe(0);
    expect(w.log.at(-1)).toMatch(/^PAPER equity SELL 4 of 4 SWKS @ 52\.00 \(horizon\), round trip \+\$13\.90 after costs$/);
  });

  it('never sells more than the paper account holds', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    await pass(w, { SWKS: history() }, p.client());
    p.fill(`${ref}:entry`, 10, 50);
    p.held.set('SWKS', 0); // sold by hand in the dashboard
    w.clock.now = after(4);
    const out = await pass(w, { SWKS: history(flat(0, 4)) }, p.client());
    expect(out.skipped).toEqual(['SWKS: exit (horizon) but the paper account holds none']);
    p.held.set('SWKS', 3);
    await pass(w, { SWKS: history(flat(0, 4)) }, p.client());
    expect(p.orders.get(`${ref}:exit`)).toMatchObject({ qty: '3' });
  });

  it('sends nothing while the switch is off, but still follows what was sent', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    await pass(w, { SWKS: history() }, p.client());
    p.fill(`${ref}:entry`, 10, 50);
    w.clock.now = after(4);
    w.signal('CRUS');
    const out = await pass(w, { SWKS: history(flat(0, 4)), CRUS: history(flat(0, 4)) }, p.client(), false);
    expect(w.row(`${ref}:entry`).status).toBe('filled');
    expect(out.skipped).toEqual(['SWKS: exit (horizon) waits for the broker: MIDAS_EQUITY_PAPER_ORDERS is off']);
    expect([...w.orders.values()].filter(o => o.symbol === 'CRUS')).toMatchObject([{ mode: 'sim' }]);
    expect(p.posts()).toBe(1);
  });

  it('does not send an order left pending from before the switch was turned off', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    p.trouble.push('down');
    await pass(w, { SWKS: history() }, p.client());
    await pass(w, { SWKS: history() }, p.client(), false);
    expect(w.row(`${ref}:entry`).status).toBe('pending');
    expect(p.orders.size).toBe(0);
    w.clock.now += DAY_MS + HOUR;
    await pass(w, { SWKS: history() }, p.client(), false);
    expect(w.row(`${ref}:entry`).status).toBe('expired');
  });
});

describe('exit rules', () => {
  /** Buys 10 SWKS at $50 in session 0 on the paper account. */
  const holding = async (o: Record<string, unknown> = {}) => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS', { horizonDays: 5, stopPrice: 45, ...o });
    await pass(w, { SWKS: history() }, p.client());
    p.fill(`${ref}:entry`, 10, 50);
    return { w, p, ref, at: (n: number, rest: DailyBar[]) => ((w.clock.now = after(n)), pass(w, { SWKS: history(rest) }, p.client())) };
  };

  it('sells at the horizon, not a session earlier', async () => {
    const { w, ref, at } = await holding();
    await at(3, flat(0, 3));
    expect(w.orders.has(`${ref}:exit`)).toBe(false);
    await at(4, flat(0, 4));
    expect(w.row(`${ref}:exit`)).toMatchObject({ qty: 10, exitReason: 'horizon', status: 'submitted' });
  });

  it('sells once a session has traded at the stop', async () => {
    const { w, ref, at } = await holding();
    await at(1, [bar(0, 50), bar(1, 48, { low: 45.01 })]);
    expect(w.orders.has(`${ref}:exit`)).toBe(false);
    await at(2, [bar(0, 50), bar(1, 48, { low: 45.01 }), bar(2, 47, { low: 44.9 })]);
    expect(w.row(`${ref}:exit`)).toMatchObject({ qty: 10, exitReason: 'stop' });
  });

  it('sells when a newer signal on the name points the other way', async () => {
    const { w, ref, at } = await holding();
    w.clock.now = after(0);
    w.signal('SWKS', { direction: 0, score: 0, reasons: ['no own return'] }); // unknown is not a reversal
    w.signal('CRUS', { direction: 0, score: -0.2 });
    await at(0, flat(0, 0));
    expect(w.orders.has(`${ref}:exit`)).toBe(false);
    w.clock.now = after(1);
    w.signal('SWKS', { direction: 0, score: -0.02, reasons: ['already priced'] });
    await at(1, flat(0, 1));
    expect(w.row(`${ref}:exit`)).toMatchObject({ qty: 10, exitReason: 'reversed' });
  });

  it('does not take a split for a crash, and sells the shares it left', async () => {
    const { w, p, ref, at } = await holding();
    const adjusted = (n: number) => bar(n, 5.1);
    p.held.set('SWKS', 100);
    await at(3, [0, 1, 2, 3].map(adjusted));
    expect(w.orders.has(`${ref}:exit`)).toBe(false);
    await at(4, [0, 1, 2, 3, 4].map(adjusted));
    expect(w.row(`${ref}:exit`)).toMatchObject({ qty: 100, exitReason: 'horizon' });
  });
});

describe('caps', () => {
  const names = Array.from({ length: 24 }, (_, i) => `N${String.fromCharCode(65 + i)}`);
  const bars = Object.fromEntries(names.map(n => [n, history()]));

  it('holds one position per name and stays inside the account in total', async () => {
    const w = world();
    for (const n of names) w.signal(n);
    const out = await pass(w, bars);
    const cost = [...w.orders.values()].map(o => o.qty * 50);
    expect(Math.max(...cost)).toBeLessThanOrEqual(0.05 * 10_000);
    expect(cost.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10_000);
    expect(w.orders.size).toBe(20);
    expect(out.skipped).toHaveLength(4);
    expect(out.skipped[0]).toMatch(/gross-cap/);

    // the next day's signal on a held name buys nothing more
    w.clock.now = after(0);
    w.signal('NA', { ref: 'supply:NA:again' });
    const again = await pass(w, { ...bars, NA: history(flat(0, 0)) });
    expect(again.skipped).toEqual(['NA: already held']);
  });

  it('gives way when another worker used the room first', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    const { upsertEquityOrders } = w.ctx.conn.reducers;
    const other: EquityOrderInput = { ref: 'supply:BIG:x:entry', signalRef: 'supply:BIG:x', symbol: 'BIG', side: 'BUY', qty: 199, mode: 'paper', status: 'submitted', brokerOrderId: 'alp-x', filledQty: 0, filledAvgPrice: 0, feeUsd: 0, exitReason: '' };
    // the other worker's row lands after this one sized its order and before the order is stored
    w.ctx.conn.reducers.upsertEquityOrders = async (a: any) => {
      w.ctx.conn.reducers.upsertEquityOrders = upsertEquityOrders;
      await upsertEquityOrders({ orders: [other] });
      w.clock.now += 1;
      await upsertEquityOrders(a);
    };
    const out = await pass(w, { SWKS: history(), BIG: history() }, p.client());
    expect(w.row(`${ref}:entry`).status).toBe('cancelled');
    expect(out).toMatchObject({ entries: 0, skipped: ['SWKS: another worker took the room'] });
    expect(p.posts()).toBe(0);
  });

  it('leaves an order alone when another worker wrote it first', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS');
    const { upsertEquityOrders } = w.ctx.conn.reducers;
    w.ctx.conn.reducers.upsertEquityOrders = async (a: any) => {
      w.ctx.conn.reducers.upsertEquityOrders = upsertEquityOrders;
      await upsertEquityOrders({ orders: [{ ...a.orders[0], qty: 7 }] });
      // … and has used up the room since, which is no reason to touch this one
      await upsertEquityOrders({ orders: [{ ...a.orders[0], ref: 'supply:BIG:x:entry', signalRef: 'supply:BIG:x', symbol: 'BIG', qty: 199 }] });
      w.clock.now += 1;
      await upsertEquityOrders(a);
    };
    expect(await pass(w, { SWKS: history(), BIG: history() }, p.client())).toMatchObject({ entries: 0, skipped: [] });
    expect(w.row(`${ref}:entry`)).toMatchObject({ status: 'pending', qty: 7 });
    expect(p.posts()).toBe(0);
  });

  it('enters nothing while a working order has no price', async () => {
    const w = world();
    w.signal('NA');
    await pass(w, bars);
    w.signal('NB');
    const out = await pass(w, { NB: history() });
    expect(out.skipped).toEqual(['NB: grossExposure is not a non-negative number']);
  });
});

describe('without a broker', () => {
  it('fills at the next open, worse by the stated slippage, and at no open before the order', async () => {
    const w = world();
    const ref = w.signal('SWKS', { horizonDays: 2 });
    const { slippageBps, feeBps } = EQUITY_EXECUTION_DEFAULTS;
    await pass(w, { SWKS: history() });
    expect(w.row(`${ref}:entry`)).toMatchObject({ mode: 'sim', status: 'submitted', qty: 10, brokerOrderId: '' });
    // session 0 is under way: its bar is not known until it is over
    const rest = [bar(0, 50, { open: 49.5 }), bar(1, 51), bar(2, 55, { open: 52 })];
    w.clock.now = session(0) + 20 * HOUR;
    await pass(w, { SWKS: history(rest) });
    expect(w.row(`${ref}:entry`).status).toBe('submitted');
    w.clock.now = after(0);
    await pass(w, { SWKS: history(rest) });
    const buy = 49.5 * (1 + slippageBps / 10_000);
    expect(w.row(`${ref}:entry`)).toMatchObject({ status: 'filled', filledQty: 10 });
    expect(w.row(`${ref}:entry`).filledAvgPrice).toBeCloseTo(buy, 10);
    expect(w.row(`${ref}:entry`).feeUsd).toBeCloseTo((10 * buy * feeBps) / 10_000, 10);
    w.clock.now = after(1);
    await pass(w, { SWKS: history(rest) });
    expect(w.row(`${ref}:exit`)).toMatchObject({ mode: 'sim', status: 'submitted', exitReason: 'horizon' });
    w.clock.now = after(2);
    await pass(w, { SWKS: history(rest) });
    expect(w.row(`${ref}:exit`).filledAvgPrice).toBeCloseTo(52 * (1 - slippageBps / 10_000), 10);
    expect(w.log.at(-1)).toMatch(/^SIM equity SELL 10 of 10 SWKS @ 51\.97 \(horizon\), round trip \+\$24\.\d\d after costs$/);
  });

  it('keeps an open simulated position simulated after keys arrive', async () => {
    const w = world();
    const p = paperAccount();
    const ref = w.signal('SWKS', { horizonDays: 1 });
    await pass(w, { SWKS: history() });
    w.clock.now = after(0);
    await pass(w, { SWKS: history(flat(0, 0)) }, p.client());
    expect(w.row(`${ref}:exit`)).toMatchObject({ mode: 'sim' });
    expect(p.calls).toEqual([]);
  });

  // The whole plane through its real handlers, day by day, with paper orders
  // switched on and no keys: nothing may leave the process.
  it('dry run: signals become simulated entries and exits in equity_order', async () => {
    const network = vi.fn(async () => {
      throw new Error('a dry run must not touch the network');
    });
    vi.stubGlobal('fetch', network);
    Object.assign(config.equities, { suppliers: ['SWKS'], ipo: false, paperOrders: true, alpacaKeyId: '', alpacaSecretKey: '' });
    const w = world();
    w.links.push({ supplier: 'SWKS', customer: 'AAPL', revenueShare: 0.6, asOf: tsFromMs(session(-30)), source: 'test' });
    // the customer rallies in sessions 0–9; the supplier only follows from session 14 on
    const all = Array.from({ length: 85 }, (_, i) => i - 40);
    const series: Record<string, DailyBar[]> = {
      AAPL: all.map(n => bar(n, 200 * (1 + 0.01 * Math.max(0, Math.min(10, n + 1))) + (n % 2))),
      SWKS: all.map(n => bar(n, 50 * (1 + 0.012 * Math.max(0, Math.min(15, n - 13))) + (n % 2) / 2)),
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    prices.load = t => (series[t] ?? []).filter(b => b.tMs + DAY_MS <= Date.now());
    for (let day = session(0); day <= session(42); day += DAY_MS) {
      for (const h of [1, 13]) {
        w.clock.now = day + h * HOUR;
        vi.setSystemTime(w.clock.now);
        await equityScan(w.ctx, {} as never, {});
        await equityOrders(w.ctx, {} as never, {});
      }
    }
    const rows = [...w.orders.values()];
    const trips = equityPositions(rows.map(o => ({ ...o, submittedMs: msFromTs(o.submittedAt) })));
    expect(rows.every(o => o.mode === 'sim' && o.brokerOrderId === '')).toBe(true);
    const closed = trips.filter(t => !t.live);
    expect(closed.length).toBeGreaterThanOrEqual(1);
    for (const t of closed) {
      expect(t.entry).toMatchObject({ side: 'BUY', status: 'filled' });
      expect(t.exits).toMatchObject([{ side: 'SELL', status: 'filled' }]);
      expect(['horizon', 'reversed']).toContain(t.exits[0].exitReason);
    }
    // round trips on one name never overlap
    const spans = trips.map(t => [t.entry.submittedMs, t.live ? Infinity : msFromTs(t.exits.at(-1)!.closedAt!)]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) expect(spans[i][0]).toBeGreaterThanOrEqual(spans[i - 1][1]);
    expect(network).not.toHaveBeenCalled();
  });

  it('carries an IPO with its stop, and never holds one into the lock-up expiry', async () => {
    const calendar = { data: { priced: { rows: [{ dealID: '1', proposedTickerSymbol: 'NEWCO', companyName: 'Newco', proposedSharePrice: '19.00', pricedDate: '1/05/2026' }] } } };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(calendar))));
    // a base in sessions 0–4, quiet until a close above it on session 22
    const listed = [...Array.from({ length: 22 }, (_, n) => bar(n, n % 2 ? 20.1 : 20)), bar(22, 22, { volume: 3_000_000 })];
    prices.load = t => (t === 'NEWCO' ? listed : []);
    vi.useFakeTimers({ toFake: ['Date'] });
    const scan = async (horizonDays: number) => {
      Object.assign(config.equities, { suppliers: [], ipo: true, horizonDays, alpacaKeyId: '', alpacaSecretKey: '' });
      const w = world();
      vi.setSystemTime((w.clock.now = after(22)));
      await equityScan(w.ctx, {} as never, {});
      await equityOrders(w.ctx, {} as never, {});
      return w;
    };
    const w = await scan(21);
    expect(w.signals).toMatchObject([{ ref: 'ipo:NEWCO:2026-01-05', direction: 1, horizonDays: 21 }]);
    expect(w.signals[0].stopPrice).toBeCloseTo(19.8);
    expect(w.row('ipo:NEWCO:2026-01-05:entry')).toMatchObject({ mode: 'sim', side: 'BUY', status: 'submitted' });
    // 180 days of lock-up less a week, 31 days in: 141 days, or 101 sessions
    expect((await scan(200)).signals[0].horizonDays).toBe(101);
  });

  it('sizes a breakout in the first weeks from what there is, and keeps the verdict when that is nothing', async () => {
    const calendar = { data: { priced: { rows: [{ dealID: '1', proposedTickerSymbol: 'NEWCO', companyName: 'Newco', proposedSharePrice: '19.00', pricedDate: '1/05/2026' }] } } };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(calendar))));
    vi.useFakeTimers({ toFake: ['Date'] });
    Object.assign(config.equities, { suppliers: [], ipo: true, horizonDays: 21, alpacaKeyId: '', alpacaSecretKey: '' });
    const scan = async (volume: number) => {
      const w = world();
      // the base is sessions 0–4; session 6 closes above it, long before 20 returns exist
      const listed = [...Array.from({ length: 6 }, (_, n) => bar(n, n % 2 ? 20.1 : 20, { volume })), bar(6, 21, { volume: 3 * volume })];
      prices.load = t => (t === 'NEWCO' ? listed : []);
      vi.setSystemTime((w.clock.now = after(6)));
      await equityScan(w.ctx, {} as never, {});
      await equityOrders(w.ctx, {} as never, {});
      return w;
    };
    const w = await scan(1_000_000);
    expect(w.signals).toMatchObject([{ ref: 'ipo:NEWCO:2026-01-05', direction: 1, reasons: [expect.stringMatching(/^sized as a new listing/)] }]);
    const bought = w.row('ipo:NEWCO:2026-01-05:entry');
    expect(bought.qty).toBeGreaterThan(0);
    expect(bought.qty * 21).toBeLessThanOrEqual(0.05 * config.equities.equityUsd);
    // no volume at all: nothing is known about what could be bought
    expect((await scan(0)).signals).toEqual([]);
  });

  it('keeps following open orders after the plane is switched off', async () => {
    Object.assign(config.equities, { suppliers: [], alpacaKeyId: '', alpacaSecretKey: '' });
    const w = world();
    expect(equityOrdersDue(w.ctx)).toBe(false);
    w.signal('SWKS', { horizonDays: 1 });
    await pass(w, { SWKS: history() });
    expect(equityOrdersDue(w.ctx)).toBe(true);
    w.clock.now = after(0);
    await pass(w, { SWKS: history(flat(0, 0)) });
    expect(equityOrdersDue(w.ctx)).toBe(true);
    w.clock.now = after(1);
    await pass(w, { SWKS: history(flat(0, 1)) });
    expect(equityOrdersDue(w.ctx)).toBe(false);
  });
});
