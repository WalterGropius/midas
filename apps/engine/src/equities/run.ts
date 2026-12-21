// The equities loop: read filings, record rule-based candidates, carry them
// through an order's life, score them.
//
// Nothing here forecasts with a model. Supply-chain "customer momentum" buys
// a supplier whose disclosed customers have risen while it has not; the IPO
// playbook never buys on listing day and waits for a base. Whether either
// carries an edge today is exactly what the record is for: every candidate is
// written before the fact (`equity_signal`) and scored later against realized
// prices, net of costs and against a benchmark.
//
// Actionable candidates also become orders (`equity_order`), from entry to
// exit: on the broker's paper account when asked for, otherwise filled from
// daily bars by the same rules. There is no live equities path.
import {
  avgDailyDollarVolume,
  customerMomentum,
  dailyVolatility,
  equityExposure,
  equityFee,
  equityOrderDone,
  equityPositions,
  evaluateEquityExit,
  evaluateIpo,
  scoreShadow,
  selectCustomerMomentum,
  simulateFill,
  sizeEquityPosition,
  trailingReturn,
  visibleBars,
  DAY_MS,
  EQUITY_EXECUTION_DEFAULTS,
  EQUITY_SIZING_DEFAULTS,
  type DailyBar,
  type EquityPosition,
  type SupplyLink,
} from '@midas/core';
import type { EquityOrder, EquityOrderInput, EquitySignal } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import type { Handler } from '../ledger/types';
import { keyedMutex } from '../util/async';
import { msFromTs, tsFromMs, utcDay } from '../util/time';
import { AlpacaClient, num, OrderRefused, orderStatus, type AlpacaOrder } from './alpaca';
import { fetchCustomerLinks, loadTickerIndex } from './edgar';
import { defaultFetch, fetchText, type FetchLike } from './http';
import { fetchIpoCalendar, toIpoRecord } from './ipo-calendar';
import { fetchDailyBars } from './prices';

const log = logger('equities');

/** The plane runs when suppliers are configured, or for IPOs once a broker key gives it prices. */
export function equitiesEnabled(): boolean {
  const e = config.equities;
  return e.suppliers.length > 0 || (e.ipo && Boolean(e.alpacaKeyId && e.alpacaSecretKey));
}

interface AlpacaBars {
  bars?: { t: string; o: number; h: number; l: number; c: number; v: number }[] | null;
  next_page_token?: string | null;
}

export function parseAlpacaBars(json: AlpacaBars): DailyBar[] {
  return (json.bars ?? [])
    .map(b => ({ tMs: Date.parse(String(b.t).slice(0, 10) + 'T00:00:00Z'), open: Number(b.o), high: Number(b.h), low: Number(b.l), close: Number(b.c), volume: Number(b.v) }))
    .filter(b => [b.tMs, b.open, b.high, b.low, b.close].every(Number.isFinite) && b.close > 0)
    .sort((a, b) => a.tMs - b.tMs);
}

/** Daily bars: the broker's data API when keys are set, the free CSV source otherwise. */
export async function dailyBars(ticker: string, fromMs: number, fetchFn: FetchLike = defaultFetch): Promise<DailyBar[]> {
  const e = config.equities;
  if (e.alpacaKeyId && e.alpacaSecretKey) {
    try {
      const url = `${e.alpacaDataUrl}/v2/stocks/${encodeURIComponent(ticker)}/bars?timeframe=1Day&start=${new Date(fromMs).toISOString().slice(0, 10)}&limit=1000&adjustment=all&feed=iex`;
      const { text } = await fetchText(fetchFn, url, { headers: { 'APCA-API-KEY-ID': e.alpacaKeyId, 'APCA-API-SECRET-KEY': e.alpacaSecretKey } });
      return parseAlpacaBars(JSON.parse(text) as AlpacaBars);
    } catch (err) {
      log.warn('broker bars failed', { ticker, err: String(err).slice(0, 200) });
      return [];
    }
  }
  return fetchDailyBars(ticker, { fromMs, fetch: fetchFn });
}

function linksFromDb(ctx: EngineCtx): SupplyLink[] {
  const out: SupplyLink[] = [];
  for (const l of ctx.conn.db.equityLink.iter()) {
    if (!l.customer) continue;
    out.push({ supplier: l.supplier, customer: l.customer, revenueShare: l.revenueShare, asOfMs: msFromTs(l.asOf), source: l.source });
  }
  return out;
}

/** Read the latest annual report of each configured supplier for named customers. */
export const equityLinks: Handler = async ctx => {
  const e = config.equities;
  if (e.suppliers.length === 0) return { result: { skipped: 'MIDAS_EQUITY_SUPPLIERS is empty' } };
  if (!e.secUserAgent) return { result: { skipped: 'MIDAS_SEC_USER_AGENT is not set (the SEC asks for a contact)' } };
  const opts = { userAgent: e.secUserAgent };
  const index = await loadTickerIndex(opts);
  let found = 0;
  let unresolved = 0;
  for (const ticker of e.suppliers) {
    try {
      const ex = await fetchCustomerLinks(ticker.toUpperCase(), { ...opts, index });
      if (!ex) continue;
      unresolved += ex.unresolved.length;
      const rows = [
        ...ex.links.map(l => ({ supplier: l.supplier, customer: l.customer, customerName: l.customerName, revenueShare: l.revenueShare, evidence: l.evidence, source: l.accession, asOf: tsFromMs(l.asOfMs) })),
        // kept for a human to resolve; a name is never guessed into a ticker
        ...ex.unresolved.filter(m => m.name).map(m => ({ supplier: ex.supplier, customer: '', customerName: m.name!, revenueShare: m.revenueShare, evidence: m.evidence, source: ex.filing.accession, asOf: tsFromMs(ex.filing.asOfMs) })),
      ];
      if (rows.length) await ctx.conn.reducers.upsertEquityLinks({ links: rows });
      found += ex.links.length;
    } catch (err) {
      log.warn('filing read failed', { ticker, err: String(err).slice(0, 200) });
    }
  }
  return { result: { suppliers: e.suppliers.length, links: found, unresolved } };
};

interface Draft {
  ref: string;
  strategy: string;
  ticker: string;
  direction: number;
  horizonDays: number;
  score: number;
  sizeUsd: number;
  stopPrice: number;
  reasons: string[];
}

/** Candidates for today, from prices as they stood at the last close. */
export const equityScan: Handler = async ctx => {
  const e = config.equities;
  const now = Date.now();
  const day = utcDay(now);
  const from = now - 120 * DAY_MS;
  const cache = new Map<string, DailyBar[]>();
  const bars = async (t: string) => {
    if (!cache.has(t)) cache.set(t, await dailyBars(t, from));
    return cache.get(t)!;
  };
  const drafts: Draft[] = [];
  const size = (b: DailyBar[]) => {
    const price = b[b.length - 1]?.close ?? NaN;
    return { price, ...sizeEquityPosition({ equity: e.equityUsd, price, dailyVol: dailyVolatility(b, now) ?? NaN, avgDailyDollarVolume: avgDailyDollarVolume(b, now) ?? NaN, grossExposure: drafts.reduce((s, d) => s + d.sizeUsd, 0) }) };
  };

  // ── supply chain: customers moved, the supplier has not
  const links = linksFromDb(ctx);
  if (links.length > 0) {
    const returns: Record<string, number | undefined> = {};
    for (const t of new Set(links.flatMap(l => [l.supplier, l.customer]))) returns[t] = trailingReturn(await bars(t), now);
    for (const c of selectCustomerMomentum(customerMomentum(links, returns, now), now)) {
      const s = c.reasons.length === 0 ? size(await bars(c.supplier)) : undefined;
      const reasons = [...c.reasons, ...(s && s.shares === 0 ? s.reasons : [])];
      drafts.push({
        ref: `supply:${c.supplier}:${day}`,
        strategy: 'supply',
        ticker: c.supplier,
        direction: reasons.length === 0 ? 1 : 0,
        horizonDays: e.horizonDays,
        score: c.gap ?? 0,
        sizeUsd: reasons.length === 0 ? (s?.notional ?? 0) : 0,
        stopPrice: 0,
        reasons: reasons.length ? reasons : [`customers ${(100 * (c.customerReturn ?? 0)).toFixed(1)}% vs own ${(100 * (c.ownReturn ?? 0)).toFixed(1)}% over the lookback`],
      });
    }
  }

  // ── IPOs: never on listing day; a base, a breakout above it, a stop under it
  let ipos = 0;
  if (e.ipo) {
    const months = [new Date(now - 35 * DAY_MS), new Date(now)].map(d => d.toISOString().slice(0, 7));
    for (const month of new Set(months)) {
      try {
        // the endpoint refuses clients that do not look like a browser; no contact detail is sent
        const cal = await fetchIpoCalendar(month, { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' });
        for (const listing of cal.priced) {
          const ipo = toIpoRecord(listing);
          if (!ipo) continue;
          ipos++;
          const b = await bars(ipo.ticker);
          if (b.length === 0) continue;
          const d = evaluateIpo(ipo, b, now);
          if (d.action !== 'enter' && d.action !== 'skip') continue;
          const s = d.action === 'enter' ? size(b) : undefined;
          const ok = d.action === 'enter' && (s?.shares ?? 0) > 0;
          drafts.push({
            // one verdict per listing: the playbook enters once or not at all
            ref: `ipo:${ipo.ticker}:${new Date(ipo.listDateMs).toISOString().slice(0, 10)}`,
            strategy: 'ipo',
            ticker: ipo.ticker,
            direction: ok ? 1 : 0,
            // the playbook leaves before the lock-up expires, however long the horizon is set
            horizonDays: Math.max(1, Math.min(e.horizonDays, Math.floor((((d.timeExitMs ?? Infinity) - now) / DAY_MS) * (5 / 7)))),
            score: d.refPrice && d.baseHigh ? d.refPrice / d.baseHigh - 1 : 0,
            sizeUsd: ok ? (s?.notional ?? 0) : 0,
            stopPrice: d.stopPrice ?? 0,
            reasons: [...d.reasons, ...(s && s.shares === 0 ? s.reasons : [])],
          });
        }
      } catch (err) {
        log.warn('ipo calendar failed', { month, err: String(err).slice(0, 200) });
      }
    }
  }

  if (drafts.length) {
    // orders are kept in `equity_order`, which points back here by ref
    await ctx.conn.reducers.insertEquitySignals({ signals: drafts.map(d => ({ ...d, orderId: '' })) });
  }
  return { result: { links: links.length, ipos, signals: drafts.length, actionable: drafts.filter(d => d.direction === 1).length } };
};

// ───────────────────────── orders ─────────────────────────

/** A signal is about the next open: past this age it is not entered, and an entry the broker never got is dropped. */
const ENTRY_FRESH_MS = DAY_MS;

const ordersLock = keyedMutex();

type Order = EquityOrder & { submittedMs: number };

export interface OrderDeps {
  /** the paper account; undefined without keys */
  broker?: AlpacaClient;
  /** MIDAS_EQUITY_PAPER_ORDERS. When off nothing is sent, but orders already sent are still followed. */
  send: boolean;
  bars(ticker: string): Promise<DailyBar[]>;
  now: number;
}

const withMs = (o: EquityOrder): Order => ({ ...o, submittedMs: msFromTs(o.submittedAt) });
const orderRows = (ctx: EngineCtx): Order[] => [...ctx.conn.db.equityOrder.iter()].map(withMs);

/** Orders are followed for as long as something is open, even after the plane is switched off. */
export function equityOrdersDue(ctx: EngineCtx): boolean {
  return equitiesEnabled() || equityPositions(orderRows(ctx)).some(p => p.live);
}

/** Writes an order and returns it as stored: the first worker to write a ref decides what it is. */
async function saveOrder(ctx: EngineCtx, o: EquityOrderInput): Promise<Order> {
  const { ref, signalRef, symbol, side, qty, mode, status, brokerOrderId, filledQty, filledAvgPrice, feeUsd, exitReason } = o;
  await ctx.conn.reducers.upsertEquityOrders({ orders: [{ ref, signalRef, symbol, side, qty, mode, status, brokerOrderId, filledQty, filledAvgPrice, feeUsd, exitReason }] });
  const row = ctx.conn.db.equityOrder.ref.find(ref);
  if (!row) throw new Error(`equity order ${ref} was not stored`);
  return withMs(row);
}

/** Brings one unfinished order up to date with whoever fills it, sending it first if the broker never got it. */
async function settleOrder(ctx: EngineCtx, d: OrderDeps, o: Order): Promise<Order> {
  const save = async (patch: Partial<EquityOrderInput>) => {
    const after = await saveOrder(ctx, { ...o, ...patch });
    if (after.filledQty > o.filledQty) {
      const [trip] = equityPositions(orderRows(ctx).filter(r => r.signalRef === after.signalRef));
      const why = after.exitReason ? ` (${after.exitReason})` : '';
      const net = trip && !trip.live ? `, round trip ${trip.cashUsd >= 0 ? '+' : '−'}$${Math.abs(trip.cashUsd).toFixed(2)} after costs` : '';
      const message = `${after.mode.toUpperCase()} equity ${after.side} ${after.filledQty} of ${after.qty} ${after.symbol} @ ${after.filledAvgPrice.toFixed(2)}${why}${net}`;
      ctx.activity({ sessionId: 0n, level: 'info', kind: 'fill', message, refId: after.ref });
    }
    return after;
  };
  if (o.mode === 'sim') {
    const f = simulateFill(o, await d.bars(o.symbol), d.now);
    if (!f) return o;
    return save(f.status === 'filled' ? { status: 'filled', filledQty: o.qty, filledAvgPrice: f.price, feeUsd: f.feeUsd } : { status: 'expired' });
  }
  if (!d.broker) return o;

  // an exit is sent however late it is
  const stale = o.side === 'BUY' && d.now - o.submittedMs > ENTRY_FRESH_MS;
  let b: AlpacaOrder | undefined;
  try {
    b =
      o.status === 'pending' && d.send && !stale
        ? await d.broker.submitOrderOnce({ symbol: o.symbol, qty: o.qty, side: o.side === 'BUY' ? 'buy' : 'sell', type: 'market', clientOrderId: o.ref })
        : await d.broker.orderByClientId(o.ref);
  } catch (err) {
    if (err instanceof OrderRefused) {
      log.warn('paper order refused', { ref: o.ref, err: `${err.message} ${err.body}`.slice(0, 200) });
      return save({ status: 'rejected' });
    }
    // no answer is not a no: the next run asks for the order by its id before sending anything
    log.warn('broker did not answer', { ref: o.ref, err: String(err).slice(0, 200) });
    return o;
  }
  if (!b) {
    // day orders live for one session, so one the broker has lost for this long is over
    const gone = o.status === 'pending' ? stale : d.now - o.submittedMs > EQUITY_EXECUTION_DEFAULTS.maxEntryWaitDays * DAY_MS;
    return gone ? save({ status: 'expired' }) : o;
  }
  const filledQty = num(b.filled_qty) ?? 0;
  const filledAvgPrice = num(b.filled_avg_price) ?? 0;
  if (filledQty > 0 && filledAvgPrice <= 0) {
    log.warn('fill without a price', { ref: o.ref, status: b.status });
    return o;
  }
  const status = orderStatus(b);
  if (status === o.status && filledQty === o.filledQty && b.id === o.brokerOrderId) return o;
  return save({ status, brokerOrderId: b.id, filledQty, filledAvgPrice, feeUsd: equityFee(filledQty, filledAvgPrice) });
}

/** A newer signal of the same playbook on the same name points the other way. A missing score is stored as 0 and says nothing. */
function signalReversed(s: EquitySignal, all: readonly EquitySignal[]): boolean {
  let newest: EquitySignal | undefined;
  for (const x of all) if (x.id > s.id && x.strategy === s.strategy && x.ticker === s.ticker && (!newest || x.id > newest.id)) newest = x;
  return newest !== undefined && newest.score * s.direction < 0;
}

/**
 * One pass over every equity order: settle what is working, exit what the rules
 * say to, enter fresh signals within the caps. Everything is derived from the
 * rows and the refs are deterministic, so a pass can die anywhere and the next
 * one, on any worker, picks up from there.
 */
export async function advanceEquityOrders(ctx: EngineCtx, d: OrderDeps) {
  const e = config.equities;
  const signals = [...ctx.conn.db.equitySignal.iter()].sort((a, b) => Number(a.id - b.id));
  const positions = () => equityPositions(orderRows(ctx)).filter(p => p.live);
  const lastClose = async (symbol: string) => visibleBars(await d.bars(symbol), d.now).at(-1)?.close;
  const exposure = async (ps: EquityPosition<Order>[]) => {
    const close = new Map<string, number | undefined>();
    for (const p of ps) close.set(p.entry.symbol, await lastClose(p.entry.symbol));
    return equityExposure(ps, s => close.get(s));
  };
  const skipped: string[] = [];
  let settled = 0;
  let exits = 0;
  let entries = 0;

  for (const o of orderRows(ctx)) if (!equityOrderDone(o) && equityOrderDone(await settleOrder(ctx, d, o))) settled++;

  // ── exits
  const open = positions().filter(p => p.openQty > 0 && !p.working);
  let held: Map<string, number> | undefined;
  if (d.broker && d.send && open.some(p => p.entry.mode === 'paper')) {
    try {
      held = new Map((await d.broker.positions()).map(p => [p.symbol, num(p.qty) ?? 0]));
    } catch (err) {
      log.warn('broker positions unavailable', { err: String(err).slice(0, 200) });
    }
  }
  for (const p of open) {
    const { symbol, mode, signalRef } = p.entry;
    const sig = signals.find(s => s.ref === signalRef);
    const last = p.exits.at(-1);
    // an exit once decided stands; an attempt that did not sell everything is repeated the next day
    if (last && utcDay(last.submittedMs) === utcDay(d.now)) continue;
    const x = evaluateEquityExit(
      { entry: p.entry, horizonDays: sig?.horizonDays ?? e.horizonDays, stopPrice: sig?.stopPrice, reversed: sig && signalReversed(sig, signals) },
      await d.bars(symbol),
      d.now
    );
    const exitReason = last?.exitReason || x.reason;
    if (!exitReason) continue;
    let qty = last ? p.openQty : p.openQty * x.split;
    if (mode === 'paper') {
      if (!held) {
        skipped.push(`${symbol}: exit (${exitReason}) waits for the broker${d.send ? '' : ': MIDAS_EQUITY_PAPER_ORDERS is off'}`);
        continue;
      }
      // the account has the last word on what there is to sell: more than it holds would open a short
      const have = Math.floor(held.get(symbol) ?? 0);
      qty = last || x.split === 1 ? Math.min(have, qty) : have;
      if (qty < 1) {
        skipped.push(`${symbol}: exit (${exitReason}) but the paper account holds none`);
        continue;
      }
    }
    const ref = `${signalRef}:exit${p.exits.length ? `:${p.exits.length + 1}` : ''}`;
    const row = await saveOrder(ctx, { ref, signalRef, symbol, side: 'SELL', qty, mode, status: mode === 'paper' ? 'pending' : 'submitted', brokerOrderId: '', filledQty: 0, filledAvgPrice: 0, feeUsd: 0, exitReason });
    exits++;
    if (mode === 'paper') await settleOrder(ctx, d, row);
  }

  // ── entries
  const mode = d.broker && d.send ? 'paper' : 'sim';
  const capUsd = e.equityUsd * EQUITY_SIZING_DEFAULTS.maxGrossFrac;
  const taken = new Set(orderRows(ctx).map(o => o.signalRef));
  for (const s of signals) {
    if (s.direction !== 1 || taken.has(s.ref) || d.now - msFromTs(s.createdAt) > ENTRY_FRESH_MS) continue;
    const live = positions();
    // one position per name, so the per-name cap holds and round trips never overlap
    if (live.some(p => p.entry.symbol === s.ticker)) {
      skipped.push(`${s.ticker}: already held`);
      continue;
    }
    const bars = await d.bars(s.ticker);
    const price = (await lastClose(s.ticker)) ?? NaN;
    const size = sizeEquityPosition({ equity: e.equityUsd, price, dailyVol: dailyVolatility(bars, d.now) ?? NaN, avgDailyDollarVolume: avgDailyDollarVolume(bars, d.now) ?? NaN, grossExposure: await exposure(live) });
    if (size.shares === 0) {
      skipped.push(`${s.ticker}: ${size.reasons.join(', ')}`);
      continue;
    }
    const row = await saveOrder(ctx, { ref: `${s.ref}:entry`, signalRef: s.ref, symbol: s.ticker, side: 'BUY', qty: size.shares, mode, status: mode === 'paper' ? 'pending' : 'submitted', brokerOrderId: '', filledQty: 0, filledAvgPrice: 0, feeUsd: 0, exitReason: '' });
    // another worker wrote this very order first; it may already be at the broker, so it stays theirs
    if (row.updatedAt.microsSinceUnixEpoch !== row.submittedAt.microsSinceUnixEpoch) continue;
    // Another worker may also have sized a different order against the same
    // room. Commits reach every cache in one order, so of two such orders the
    // later writer sees both: check again before anything is sent. Both may
    // stand down, never neither. (The rows' timestamps do not follow the
    // commit order strictly enough to pick a winner by.)
    const others = positions().filter(p => p.entry.ref !== row.ref);
    if (others.some(p => p.entry.symbol === row.symbol) || !((await exposure(others)) + row.qty * price <= capUsd)) {
      await saveOrder(ctx, { ...row, status: 'cancelled' });
      skipped.push(`${s.ticker}: another worker took the room`);
      continue;
    }
    entries++;
    if (mode === 'paper') await settleOrder(ctx, d, row);
  }

  if (skipped.length) log.info('equity orders held back', { n: skipped.length, first: skipped[0] });
  return { mode, settled, exits, entries, live: positions().length, skipped: skipped.slice(0, 20) };
}

/** Follow every equity order from entry to exit: on the paper account when asked for, simulated otherwise. */
export const equityOrders: Handler = ctx =>
  ordersLock('equity', async () => {
    const e = config.equities;
    const now = Date.now();
    const from = Math.min(now - 120 * DAY_MS, ...equityPositions(orderRows(ctx)).filter(p => p.live).map(p => p.entry.submittedMs - 10 * DAY_MS));
    const cache = new Map<string, Promise<DailyBar[]>>();
    const bars = (t: string) => cache.get(t) ?? cache.set(t, dailyBars(t, from)).get(t)!;
    const broker = e.alpacaKeyId && e.alpacaSecretKey ? new AlpacaClient({ keyId: e.alpacaKeyId, secretKey: e.alpacaSecretKey }) : undefined;
    return { result: await advanceEquityOrders(ctx, { broker, send: e.paperOrders, bars, now }) };
  });

/** Score candidates whose horizon has passed, from realized prices only. */
export const equityScore: Handler = async ctx => {
  const now = Date.now();
  const due = [...ctx.conn.db.equitySignal.iter()].filter(s => s.direction !== 0 && s.scoredAt === undefined && now - msFromTs(s.createdAt) > s.horizonDays * DAY_MS);
  if (due.length === 0) return { result: { scored: 0 } };
  const from = Math.min(...due.map(s => msFromTs(s.createdAt))) - 10 * DAY_MS;
  const benchmark = await dailyBars(config.equities.benchmark, from);
  // A signal is scored once. Scored without the benchmark it would never get an excess return, so wait for one.
  if (benchmark.length === 0) return { result: { due: due.length, scored: 0, waiting: 'benchmark bars' } };
  const scores = [];
  for (const s of due) {
    const b = await dailyBars(s.ticker, from);
    const r = scoreShadow({ ticker: s.ticker, signalMs: msFromTs(s.createdAt), direction: 'long', horizonDays: s.horizonDays, stopPrice: s.stopPrice > 0 ? s.stopPrice : undefined }, b, now, { benchmarkBars: benchmark });
    // no bars for the window means no score: the record is never filled from missing data
    if (r) scores.push({ ref: s.ref, entryPrice: r.entryPrice, realizedReturn: r.netReturn, excessReturn: r.excessReturn });
  }
  if (scores.length) await ctx.conn.reducers.scoreEquitySignals({ scores });
  return { result: { due: due.length, scored: scores.length } };
};
