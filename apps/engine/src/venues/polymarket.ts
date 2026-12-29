// Polymarket: Gamma (metadata/search), CLOB V2 REST (books, history) and
// order placement through @polymarket/clob-client-v2 with a viem signer.
// CLOB V2 went live 2026-04-28 (pUSD collateral); V1 clients are rejected.
import type { BookLevel } from '@midas/core';
import { config } from '../config';
import { logger } from '../log';
import type { LiveClientStatus, LiveVenue, VenueFill, VenueOrderState, VenuePosition, VenueTrade } from '../trade/reconcile';
import { fetchJson, retry } from '../util/async';
import type { Book, OrderAck, OutcomeGroup, Venue, VenueMarket, VenueOrder } from './types';

const log = logger('polymarket');

function parseJsonArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== 'string' || !v) return [];
  try {
    const arr = JSON.parse(v);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

function n(v: unknown, dflt = 0): number {
  const x = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(x) ? x : dflt;
}

/** Map a Gamma market object (outcomes/prices/tokens are JSON strings). */
export function fromGamma(m: Record<string, any>, event?: Record<string, any>): VenueMarket | undefined {
  const tokens = parseJsonArray(m.clobTokenIds);
  const outcomes = parseJsonArray(m.outcomes).map(o => o.toLowerCase());
  const prices = parseJsonArray(m.outcomePrices).map(Number);
  if (!m.conditionId || tokens.length < 2) return undefined;
  const yesIdx = Math.max(0, outcomes.indexOf('yes'));
  const noIdx = yesIdx === 0 ? 1 : 0;
  const closed = Boolean(m.closed);
  const yesPrice = prices[yesIdx];
  // A market the oracle has finished can settle at a fraction (50-50, voided);
  // without the oracle's word only an unambiguous price counts as resolved.
  const settled = String(m.umaResolutionStatus ?? '').toLowerCase() === 'resolved';
  const resolvedYes = !closed || !Number.isFinite(yesPrice)
    ? undefined
    : yesPrice >= 0.99
      ? 1
      : yesPrice <= 0.01
        ? 0
        : settled
          ? yesPrice
          : undefined;
  const rewards = Array.isArray(m.clobRewards) ? (m.clobRewards as { rewardsDailyRate?: number }[]) : [];
  const tags = (event?.tags ?? m.tags ?? []) as { label?: string; slug?: string }[];
  return {
    conditionId: String(m.conditionId),
    marketId: String(m.id ?? ''),
    question: String(m.question ?? ''),
    slug: String(m.slug ?? ''),
    description: String(m.description ?? '').slice(0, 4000),
    category: String(m.category ?? tags[0]?.label ?? event?.category ?? ''),
    endDate: String(m.endDate ?? m.endDateIso ?? ''),
    yesTokenId: tokens[yesIdx],
    noTokenId: tokens[noIdx],
    tickSize: n(m.orderPriceMinTickSize, 0.01),
    minOrderSize: n(m.orderMinSize, 5),
    negRisk: Boolean(m.negRisk),
    eventId: String(event?.id ?? m.events?.[0]?.id ?? ''),
    negRiskMarketId: String(m.negRiskMarketID ?? ''),
    outcomeLabel: String(m.groupItemTitle ?? ''),
    feeRate: m.feesEnabled === false ? 0 : n(m.feeSchedule?.rate, config.polymarket.defaultFeeRate),
    active: Boolean(m.active) && !closed && m.acceptingOrders !== false,
    closed,
    bestBid: n(m.bestBid, NaN),
    bestAsk: n(m.bestAsk, NaN),
    lastPrice: n(m.lastTradePrice, Number.isFinite(yesPrice) ? yesPrice : 0.5),
    volumeDay: n(m.volume24hr),
    liquidity: n(m.liquidityNum ?? m.liquidity),
    resolvedYes,
    rewardsMinSize: n(m.rewardsMinSize),
    // Gamma quotes the band in cents
    rewardsMaxSpread: n(m.rewardsMaxSpread) / 100,
    rewardsDailyRate: rewards.reduce((sum, r) => sum + n(r.rewardsDailyRate), 0),
  };
}

/**
 * A Gamma event as an outcome group. Only neg-risk events qualify: the
 * neg-risk adapter is what guarantees a single winner. The group is exhaustive
 * only when nothing outside the tradeable list can still win — augmented
 * events keep unnamed placeholder outcomes, and an outcome that is closed
 * without a clean NO might yet resolve YES.
 */
export function groupFromGammaEvent(ev: Record<string, any>): OutcomeGroup | undefined {
  if (!ev?.negRisk || !ev.id) return undefined;
  const all = ((ev.markets ?? []) as Record<string, any>[]).map(m => fromGamma(m, ev)).filter((m): m is VenueMarket => Boolean(m));
  // one outcome already won: the event is decided
  if (all.some(m => m.resolvedYes === 1)) return undefined;
  const markets = all.filter(m => m.active);
  const dangling = all.filter(m => !m.active && m.resolvedYes !== 0).length;
  const ends = markets.map(m => Date.parse(m.endDate)).filter(Number.isFinite);
  return {
    venue: 'polymarket',
    eventId: String(ev.id),
    title: String(ev.title ?? ''),
    markets,
    mutuallyExclusive: true,
    exhaustive: !ev.negRiskAugmented && dangling === 0,
    endDate: ends.length > 0 ? new Date(Math.max(...ends)).toISOString() : '',
    volumeDay: n(ev.volume24hr),
  };
}

function levels(raw: { price: string; size: string }[] | undefined): BookLevel[] {
  return (raw ?? []).map(l => ({ price: Number(l.price), size: Number(l.size) })).filter(l => l.size > 0);
}

// ─────────────────────────── trading client (lazy) ───────────────────────────

interface ClobV2 {
  createOrDeriveApiKey(): Promise<{ key: string; secret: string; passphrase: string }>;
  createAndPostOrder(
    order: { tokenID: string; price: number; size: number; side: string; expiration?: number },
    options: { tickSize: string; negRisk?: boolean },
    orderType?: string,
    postOnly?: boolean
  ): Promise<{ success: boolean; errorMsg: string; orderID: string; status: string }>;
  createAndPostMarketOrder(
    order: { tokenID: string; price?: number; amount: number; side: string },
    options: { tickSize: string; negRisk?: boolean },
    orderType?: string
  ): Promise<{ success: boolean; errorMsg: string; orderID: string; status: string }>;
  cancelOrder(p: { orderID: string }): Promise<unknown>;
  cancelAll(): Promise<unknown>;
  getOrder(id: string): Promise<Record<string, any> | null>;
  getOpenOrders(): Promise<Record<string, any>[]>;
  getTrades(params: { maker_address?: string; after?: string }): Promise<Record<string, any>[]>;
}

interface Session {
  client: ClobV2;
  creds: { key: string; secret: string; passphrase: string };
  /** the address that holds the positions */
  wallet: string;
}

async function connectClob(): Promise<Session> {
  // Loaded only when live trading is configured, so paper mode needs no wallet deps.
  const mod = (await import('@polymarket/clob-client-v2')) as any;
  const { createWalletClient, http } = (await import('viem')) as any;
  const { privateKeyToAccount } = (await import('viem/accounts')) as any;
  const { polygon } = (await import('viem/chains')) as any;
  const pk = config.live.privateKey.startsWith('0x') ? config.live.privateKey : `0x${config.live.privateKey}`;
  const account = privateKeyToAccount(pk);
  const signer = createWalletClient({ account, chain: polygon, transport: http() });
  const l1 = new mod.ClobClient({ host: config.polymarket.clobUrl, chain: mod.Chain.POLYGON, signer });
  const creds = await l1.createOrDeriveApiKey();
  // without throwOnError the SDK hands back an error object where the key should be
  if (!creds?.key || !creds.secret || !creds.passphrase) throw new Error(`no API key: ${String(creds?.error ?? 'empty answer')}`);
  const client = new mod.ClobClient({
    host: config.polymarket.clobUrl,
    chain: mod.Chain.POLYGON,
    signer,
    creds,
    signatureType: config.live.signatureType,
    funderAddress: config.live.funder || undefined,
    throwOnError: true,
  });
  log.info('CLOB V2 trading client ready', { signatureType: config.live.signatureType });
  return { client: client as ClobV2, creds, wallet: config.live.funder || account.address };
}

/**
 * Keeps a connection once it works and never keeps a failure: a venue that was
 * down for a minute at boot must not disable exits until the next restart.
 * After a failure callers get the reason at once until the next try is due.
 */
export class LazyClient<T> {
  private value?: T;
  private pending?: Promise<T>;
  private failures = 0;
  private nextTryMs = 0;
  private error = '';

  constructor(
    private connect: () => Promise<T>,
    private opts: { baseMs?: number; maxMs?: number; redact?: () => string } = {},
    private nowMs: () => number = Date.now
  ) {}

  async get(): Promise<T> {
    if (this.value !== undefined) return this.value;
    if (this.pending) return this.pending;
    const wait = this.nextTryMs - this.nowMs();
    if (wait > 0) throw new Error(`trading client unavailable: ${this.error} (next try in ${Math.ceil(wait / 1000)} s)`);
    this.pending = this.connect()
      .then(v => {
        this.failures = 0;
        this.error = '';
        return (this.value = v);
      })
      .catch(err => {
        const secret = this.opts.redact?.() ?? '';
        const text = String((err as Error)?.message ?? err);
        this.error = (secret ? text.replaceAll(secret, '[redacted]') : text).slice(0, 200);
        const { baseMs = 1000, maxMs = 60_000 } = this.opts;
        this.nextTryMs = this.nowMs() + Math.min(maxMs, baseMs * 2 ** this.failures++);
        log.warn('trading client failed to start', { attempt: this.failures, err: this.error });
        throw new Error(`trading client unavailable: ${this.error}`);
      })
      .finally(() => (this.pending = undefined));
    return this.pending;
  }

  /** Drop a connection the venue no longer accepts; the next call makes a new one. */
  reset(why: string) {
    this.value = undefined;
    this.error = why;
  }

  status(): LiveClientStatus {
    if (this.value !== undefined) return { state: 'ready', error: '', failures: 0 };
    if (this.pending) return { state: 'connecting', error: this.error, failures: this.failures };
    return { state: this.error ? 'failed' : 'idle', error: this.error, failures: this.failures };
  }
}

const session = new LazyClient(connectClob, { redact: () => config.live.privateKey.replace(/^0x/, '') });

const httpStatus = (err: unknown): number | undefined => (err as { status?: number })?.status;

async function withClob<T>(fn: (s: Session) => Promise<T>): Promise<T> {
  const s = await session.get();
  try {
    return await fn(s);
  } catch (err) {
    if (httpStatus(err) === 401) session.reset('the venue rejected the API key');
    throw err;
  }
}

/** An ack that can also say "I do not know": the request may have reached the venue. */
export interface LiveAck extends OrderAck {
  unknown?: boolean;
}

/** The venue answered with a refusal (4xx), as opposed to a timeout or a broken connection. */
export function isRefusal(err: unknown): boolean {
  const status = httpStatus(err);
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

// ───────────────────── fills, orders and positions (live) ─────────────────────

const positive = (v: unknown) => {
  const x = n(v, NaN);
  return x > 0 ? x : undefined;
};

/**
 * One venue trade as fills per order, from a user-channel message or a
 * /data/trades row (same fields). A trade has one taker order and any number of
 * maker orders; which of them are ours is for the ledger to say. With `wallet`,
 * maker fills also say whether that address placed them.
 */
export function parseTrade(raw: Record<string, any>, wallet?: string): VenueTrade | undefined {
  const size = positive(raw.size);
  const price = positive(raw.price);
  if (!raw.id || !size || !price || price >= 1) return undefined;
  const takerSide: 'BUY' | 'SELL' = String(raw.side ?? '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
  const legs: { orderId: string; shares: number; price: number; tokenId: string; own?: boolean }[] = [];
  for (const m of Array.isArray(raw.maker_orders) ? raw.maker_orders : []) {
    const shares = positive(m.matched_amount);
    const p = positive(m.price);
    if (!m.order_id || !shares || !p || p >= 1) return undefined;
    legs.push({ orderId: String(m.order_id), shares, price: p, tokenId: String(m.asset_id), own: wallet === undefined ? undefined : String(m.maker_address ?? '').toLowerCase() === wallet.toLowerCase() });
  }
  const fills: VenueFill[] = legs.map(l => ({
    orderId: l.orderId,
    maker: true,
    tokenId: l.tokenId,
    // against the same token a maker is on the other side; against the other token both buy or both sell
    side: l.tokenId === String(raw.asset_id) ? (takerSide === 'BUY' ? 'SELL' : 'BUY') : takerSide,
    own: l.own,
    legs: [{ shares: l.shares, price: l.price }],
  }));
  if (raw.taker_order_id) {
    // The taker pays each maker's price; a maker of the other outcome is
    // matched by minting or merging, at the complement of its price.
    const own = legs.map(l => ({ shares: l.shares, price: l.tokenId === String(raw.asset_id) ? l.price : 1 - l.price }));
    const covered = own.reduce((sum, l) => sum + l.shares, 0);
    fills.push({ orderId: String(raw.taker_order_id), maker: false, legs: Math.abs(covered - size) <= 1e-4 * size ? own : [{ shares: size, price }] });
  }
  const t = n(raw.match_time ?? raw.matchtime ?? raw.timestamp);
  return {
    id: String(raw.id),
    tokenId: String(raw.asset_id ?? ''),
    side: takerSide,
    // RETRYING is still on its way; only FAILED means it will never settle
    failed: /FAILED$/.test(String(raw.status ?? '').toUpperCase()),
    tMs: t > 1e12 ? t : t * 1000,
    fills,
  };
}

export function parseOrderState(raw: Record<string, any>): VenueOrderState {
  const status = String(raw.status ?? '').toUpperCase().replace(/^ORDER_STATUS_/, '');
  return {
    id: String(raw.id ?? ''),
    tokenId: String(raw.asset_id ?? ''),
    side: String(raw.side ?? '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
    matched: n(raw.size_matched, NaN),
    state: status === 'MATCHED' ? 'matched' : /^(CANCELED|CANCELLED|INVALID|UNMATCHED|EXPIRED)/.test(status) ? 'cancelled' : 'live',
  };
}

interface PositionsPage {
  data?: { token_id?: string; condition_id?: string; current_size?: number | string; status?: string }[];
  pagination?: { has_more?: boolean; next_cursor?: string | null };
}

/**
 * The user channel: our own orders and trades as they happen. It only shortens
 * the delay — everything it says is also read back by the polling pass, so a
 * missed message costs seconds and never a fill.
 */
function userStream(on: { trade: (t: VenueTrade) => void; wake: () => void }): () => void {
  let ws: WebSocket | undefined;
  let ping: NodeJS.Timeout | undefined;
  let again: NodeJS.Timeout | undefined;
  let backoff = 1000;
  let closed = false;
  const later = () => {
    if (closed) return;
    again = setTimeout(() => void open(), backoff);
    backoff = Math.min(60_000, backoff * 2);
  };
  const open = async () => {
    let s: Session;
    try {
      s = await session.get();
    } catch {
      return later();
    }
    if (closed) return;
    const sock = (ws = new WebSocket(config.polymarket.userWsUrl));
    sock.onopen = () => {
      backoff = 1000;
      sock.send(JSON.stringify({ auth: { apiKey: s.creds.key, secret: s.creds.secret, passphrase: s.creds.passphrase }, type: 'user' }));
      ping = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send('PING'), 10_000);
      log.info('user channel connected');
      on.wake(); // whatever happened while we were away
    };
    sock.onmessage = ev => {
      const data = String(ev.data);
      if (data === 'PONG' || data === 'PING') return;
      let msg: unknown;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      for (const m of (Array.isArray(msg) ? msg : [msg]) as Record<string, any>[]) {
        if (m?.event_type === 'trade') {
          const t = parseTrade(m);
          if (t) on.trade(t);
        }
        if (m?.event_type === 'trade' || m?.event_type === 'order') on.wake();
      }
    };
    sock.onclose = () => {
      clearInterval(ping);
      later();
    };
    sock.onerror = () => {
      /* onclose follows */
    };
  };
  void open();
  return () => {
    closed = true;
    clearInterval(ping);
    clearTimeout(again);
    ws?.close();
  };
}

export const polymarketLive: LiveVenue = {
  id: 'polymarket',
  configured: () => Boolean(config.live.privateKey),
  status: () => session.status(),

  trades: afterMs =>
    withClob(async ({ client, wallet }) => {
      const rows = await client.getTrades({ maker_address: wallet, after: String(Math.floor(afterMs / 1000)) });
      const out: VenueTrade[] = [];
      for (const r of rows) {
        const t = parseTrade(r, wallet);
        if (t) out.push(t);
        // never booked, so it surfaces as an order or position that does not add up
        else log.error('unreadable venue trade', { id: String(r?.id ?? '?') });
      }
      return out;
    }),

  order: id =>
    withClob(async ({ client }) => {
      try {
        const raw = await client.getOrder(id);
        return raw?.id ? parseOrderState(raw) : undefined;
      } catch (err) {
        if (httpStatus(err) === 404) return undefined;
        throw err;
      }
    }),

  openOrders: () => withClob(async ({ client }) => (await client.getOpenOrders()).map(parseOrderState)),

  positions: () =>
    withClob(async ({ wallet }) => {
      const out: VenuePosition[] = [];
      let cursor = '';
      for (let page = 0; page < 50; page++) {
        const url = `${config.polymarket.dataApiUrl}/v2/positions?user=${wallet}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const res = await fetchJson<PositionsPage>(url);
        if (!Array.isArray(res.data)) throw new Error('unexpected positions answer');
        for (const p of res.data) {
          const shares = Number(p.current_size);
          if (!p.token_id || !Number.isFinite(shares)) throw new Error('unexpected position row');
          out.push({ tokenId: String(p.token_id), conditionId: String(p.condition_id ?? ''), shares, open: String(p.status ?? 'OPEN').toUpperCase() === 'OPEN' });
        }
        if (!res.pagination?.has_more) return out;
        cursor = String(res.pagination.next_cursor ?? '');
        if (!cursor) break;
      }
      // half a list would look like missing positions
      throw new Error('positions list is incomplete');
    }),

  cancel: id => withClob(async ({ client }) => void (await client.cancelOrder({ orderID: id }))),

  stream: userStream,
};

function tickString(t: number): string {
  const allowed = ['0.1', '0.01', '0.005', '0.0025', '0.001', '0.0001'];
  return allowed.find(a => Math.abs(Number(a) - t) < 1e-9) ?? '0.01';
}

export function roundToTick(price: number, tick: number, side: 'BUY' | 'SELL'): number {
  const steps = side === 'BUY' ? Math.floor(price / tick + 1e-9) : Math.ceil(price / tick - 1e-9);
  return Math.min(1 - tick, Math.max(tick, Number((steps * tick).toFixed(6))));
}

/**
 * The venue pulls a GTD order one minute before its stated expiration and
 * refuses one less than three minutes ahead (docs, read 2026-12-29).
 */
export function gtdExpiration(expiresAtMs: number, nowMs = Date.now()): number {
  return Math.max(Math.ceil(expiresAtMs / 1000) + 60, Math.ceil(nowMs / 1000) + 190);
}

interface PriceHistoryPage {
  data?: { timestamp?: number; price?: number | string }[];
  pagination?: { has_more?: boolean; next_cursor?: string | null };
}

export function parsePriceHistory(res: PriceHistoryPage): { tMs: number; p: number }[] {
  return (res.data ?? [])
    .map(h => ({ tMs: Number(h.timestamp) * 1000, p: Number(h.price) }))
    .filter(h => Number.isFinite(h.tMs) && h.tMs > 0 && Number.isFinite(h.p) && h.p >= 0 && h.p <= 1);
}

export const polymarket: Venue = {
  id: 'polymarket',
  canTrade: () => config.live.enabled && Boolean(config.live.privateKey),
  owns: id => id.startsWith('0x'),

  async getMarkets(conditionIds) {
    const out: VenueMarket[] = [];
    for (let i = 0; i < conditionIds.length; i += 20) {
      const chunk = conditionIds.slice(i, i + 20);
      const qs = chunk.map(c => `condition_ids=${encodeURIComponent(c)}`).join('&');
      // closed defaults to false on Gamma; ask for both so resolutions are seen
      const [open, closed] = await Promise.all(
        [false, true].map(c =>
          retry(() => fetchJson<Record<string, any>[]>(`${config.polymarket.gammaUrl}/markets?${qs}&closed=${c}&limit=100`), {
            label: 'gamma.markets',
          })
        )
      );
      for (const m of [...(open ?? []), ...(closed ?? [])]) {
        const vm = fromGamma(m);
        if (vm && !out.some(x => x.conditionId === vm.conditionId)) out.push(vm);
      }
    }
    return out;
  },

  async search(query, limit = 20) {
    const res = await fetchJson<{ events?: Record<string, any>[] }>(
      `${config.polymarket.gammaUrl}/public-search?q=${encodeURIComponent(query)}&limit_per_type=${limit}&events_status=active`
    );
    const out: VenueMarket[] = [];
    for (const ev of res.events ?? []) for (const m of ev.markets ?? []) {
      const vm = fromGamma(m, ev);
      if (vm && vm.active) out.push(vm);
    }
    return out.slice(0, limit * 3);
  },

  async getBook(market, outcome) {
    const tokenId = outcome === 'YES' ? market.yesTokenId : market.noTokenId;
    const raw = await retry(
      () =>
        fetchJson<{ bids: { price: string; size: string }[]; asks: { price: string; size: string }[]; timestamp?: string; tick_size?: string; min_order_size?: string }>(
          `${config.polymarket.clobUrl}/book?token_id=${tokenId}`,
          { timeoutMs: 8000 }
        ),
      { label: 'clob.book', attempts: 2 }
    );
    // CLOB returns bids ascending and asks descending (best LAST); normalize.
    return {
      bids: levels(raw.bids).sort((a, b) => b.price - a.price),
      asks: levels(raw.asks).sort((a, b) => a.price - b.price),
      tsMs: Date.now(),
      // Time of the last change to this book, in ms, not of the answer. Measured
      // 2026-12-29 on 320 tokens: in 640 pairs of polls it changed exactly when
      // `hash` did, and the oldest was 1,171 s.
      venueTsMs: n(raw.timestamp) || undefined,
      tickSize: raw.tick_size ? Number(raw.tick_size) : market.tickSize,
      minOrderSize: raw.min_order_size ? Number(raw.min_order_size) : market.minOrderSize,
    };
  },

  // The CLOB /prices-history route was retired (HTTP 410); history now lives on
  // the data API, keyed by token and paged by cursor.
  async priceHistory(market, { minutes, fidelityMin = 1 }) {
    const end = Math.floor(Date.now() / 1000);
    const start = end - minutes * 60;
    const base = `${config.polymarket.dataApiUrl}/v2/prices-history?token_id=${market.yesTokenId}&start=${start}&end=${end}&bucket_seconds=${Math.max(1, fidelityMin) * 60}&limit=1000`;
    const out: { tMs: number; p: number }[] = [];
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const res = await fetchJson<PriceHistoryPage>(cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base);
      out.push(...parsePriceHistory(res));
      cursor = res.pagination?.has_more && res.pagination.next_cursor ? String(res.pagination.next_cursor) : '';
      if (!cursor) break;
    }
    return out.sort((a, b) => a.tMs - b.tMs);
  },

  async outcomeGroup(eventId) {
    const ev = await retry(() => fetchJson<Record<string, any>>(`${config.polymarket.gammaUrl}/events/${encodeURIComponent(eventId)}`), {
      label: 'gamma.event',
      attempts: 2,
    });
    return groupFromGammaEvent(ev);
  },

  async topGroupIds(limit) {
    // Listing events directly drags in sports events with hundreds of markets
    // each; the busiest markets name their events at a fraction of the bytes.
    // Gamma caps a page at 100 rows whatever `limit` says.
    const ids: string[] = [];
    for (let page = 0; page < 6 && ids.length < limit; page++) {
      const rows = await fetchJson<Record<string, any>[]>(
        `${config.polymarket.gammaUrl}/markets?closed=false&active=true&order=volume24hr&ascending=false&limit=100&offset=${page * 100}`
      );
      for (const m of rows ?? []) {
        const id = m.negRisk ? String(m.events?.[0]?.id ?? '') : '';
        if (id && !ids.includes(id)) ids.push(id);
      }
      if ((rows ?? []).length < 100) break;
    }
    return ids.slice(0, limit);
  },

  /**
   * Sends the order and reports what is certain about it. Fill sizes are not
   * taken from this answer (its units are ambiguous and it can precede the
   * match): trade/reconcile.ts books them from the venue's trade records.
   */
  async placeOrder(o: VenueOrder): Promise<LiveAck> {
    const rejected = (error: string): LiveAck => ({ ok: false, externalId: '', status: 'rejected', filledSize: 0, avgPrice: 0, error });
    if (!this.canTrade()) return rejected('live trading not configured');
    if (o.orderType === 'GTD' && o.expiresAtMs === undefined) return rejected('a GTD order needs an end');
    let c: ClobV2;
    try {
      c = (await session.get()).client;
    } catch (err) {
      return rejected(String((err as Error)?.message ?? err));
    }
    const price = roundToTick(o.price, o.market.tickSize || 0.01, o.side);
    const opts = { tickSize: tickString(o.market.tickSize), negRisk: o.market.negRisk };
    try {
      // FAK/FOK take liquidity now (amount = USD for BUY, shares for SELL; price = worst acceptable);
      // GTC/GTD rest on the book (optionally post-only, i.e. maker, fee-free).
      const r =
        o.orderType === 'FAK' || o.orderType === 'FOK'
          ? await c.createAndPostMarketOrder(
              { tokenID: o.tokenId, price, amount: Number((o.side === 'BUY' ? o.size * price : o.size).toFixed(2)), side: o.side },
              opts,
              o.orderType
            )
          : await c.createAndPostOrder(
              { tokenID: o.tokenId, price, size: Number(o.size.toFixed(2)), side: o.side, ...(o.orderType === 'GTD' ? { expiration: gtdExpiration(o.expiresAtMs!) } : {}) },
              opts,
              o.orderType,
              o.postOnly ?? false
            );
      if (r?.success === false) return rejected(r.errorMsg || 'refused by the venue');
      if (!r?.orderID) return { ...rejected('the venue sent no order id'), status: 'open', unknown: true };
      return { ok: true, externalId: r.orderID, status: 'open', filledSize: 0, avgPrice: 0, error: r.errorMsg || undefined };
    } catch (err) {
      if (httpStatus(err) === 401) session.reset('the venue rejected the API key');
      const error = String((err as Error)?.message ?? err).slice(0, 300);
      // a timeout says nothing about the order: it may be filled already
      return isRefusal(err) ? rejected(error) : { ...rejected(error), status: 'open', unknown: true };
    }
  },

  async cancelOrder(externalId) {
    if (!this.canTrade()) return;
    await polymarketLive.cancel(externalId);
  },

  async cancelAll() {
    if (!this.canTrade()) return;
    await withClob(({ client }) => client.cancelAll());
  },
};
