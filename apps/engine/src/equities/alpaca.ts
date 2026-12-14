// Minimal Alpaca trading-API v2 client for paper-trading the equity playbooks.
//
// Money safety is in the constructor, not the caller's good intentions: the
// client only talks to the paper endpoint unless it is built with
// `allowLive: true`, and nothing in this file reads the environment — whoever
// wires it decides that from the repo's live-trading gates. Every order needs
// a caller-supplied `client_order_id`, so a retry after a timeout can look the
// order up instead of sending it twice; requests are never retried here.
//
// Alpaca sends decimals as strings. They are kept as strings on the wire types
// and converted only by `num`, which returns undefined rather than NaN.
import { HttpError } from '../util/async';
import { defaultFetch, fetchText, type FetchLike } from './http';

export const ALPACA_PAPER_URL = 'https://paper-api.alpaca.markets';

export interface AlpacaOptions {
  keyId: string;
  secretKey: string;
  /** defaults to the paper endpoint */
  baseUrl?: string;
  /** required to use any base URL other than the paper endpoint */
  allowLive?: boolean;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export interface AlpacaAccount {
  id: string;
  status: string;
  currency?: string;
  cash?: string;
  buying_power?: string;
  equity?: string;
  last_equity?: string;
  long_market_value?: string;
  short_market_value?: string;
  trading_blocked?: boolean;
  account_blocked?: boolean;
  multiplier?: string;
}

export interface AlpacaPosition {
  asset_id: string;
  symbol: string;
  qty: string;
  side: 'long' | 'short';
  avg_entry_price: string;
  market_value: string;
  cost_basis: string;
  unrealized_pl: string;
  current_price: string;
}

export interface AlpacaClock {
  timestamp: string;
  is_open: boolean;
  next_open: string;
  next_close: string;
}

export interface AlpacaOrder {
  id: string;
  client_order_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  type: string;
  time_in_force: string;
  status: string;
  qty: string | null;
  filled_qty: string;
  filled_avg_price: string | null;
  limit_price: string | null;
  submitted_at?: string;
  filled_at?: string | null;
}

export interface AlpacaOrderRequest {
  symbol: string;
  /** whole shares */
  qty: number;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  /** required for limit orders */
  limitPrice?: number;
  /** idempotency key, at most 128 characters; reuse it when retrying */
  clientOrderId: string;
}

export interface AlpacaCancelResult {
  id: string;
  status: number;
}

/** Decimal string → number; undefined for anything that is not a finite number. */
export function num(s: string | number | null | undefined): number | undefined {
  if (s === null || s === undefined || s === '') return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

export class AlpacaClient {
  readonly baseUrl: string;
  readonly paper: boolean;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: AlpacaOptions) {
    let url: URL;
    try {
      url = new URL(opts.baseUrl ?? ALPACA_PAPER_URL);
    } catch {
      throw new Error(`Alpaca base URL is not a URL: ${opts.baseUrl}`);
    }
    this.paper = url.protocol === 'https:' && url.host === new URL(ALPACA_PAPER_URL).host;
    if (!this.paper && opts.allowLive !== true) {
      throw new Error(`refusing non-paper Alpaca endpoint ${url.origin}: pass allowLive: true from behind the live-trading gates`);
    }
    if (url.protocol !== 'https:') throw new Error('Alpaca base URL must be https');
    if (!opts.keyId || !opts.secretKey) throw new Error('Alpaca key id and secret key are required');
    this.baseUrl = url.origin;
    this.headers = { 'APCA-API-KEY-ID': opts.keyId, 'APCA-API-SECRET-KEY': opts.secretKey, Accept: 'application/json' };
    this.fetchFn = opts.fetch ?? defaultFetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  private async call<T>(method: string, path: string, body?: unknown, accept?: number[]): Promise<{ status: number; json: T }> {
    const { status, text } = await fetchText(this.fetchFn, this.baseUrl + path, {
      method,
      headers: body === undefined ? this.headers : { ...this.headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: this.timeoutMs,
      accept,
    });
    return { status, json: (text ? JSON.parse(text) : undefined) as T };
  }

  async account(): Promise<AlpacaAccount> {
    return (await this.call<AlpacaAccount>('GET', '/v2/account')).json;
  }

  async positions(): Promise<AlpacaPosition[]> {
    return (await this.call<AlpacaPosition[]>('GET', '/v2/positions')).json ?? [];
  }

  async clock(): Promise<AlpacaClock> {
    return (await this.call<AlpacaClock>('GET', '/v2/clock')).json;
  }

  /** Day order for whole shares. Throws before sending anything malformed. */
  async submitOrder(req: AlpacaOrderRequest): Promise<AlpacaOrder> {
    if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(req.symbol)) throw new Error(`bad symbol: ${req.symbol}`);
    if (!Number.isSafeInteger(req.qty) || req.qty < 1) throw new Error(`qty must be a positive whole number, got ${req.qty}`);
    if (req.side !== 'buy' && req.side !== 'sell') throw new Error(`bad side: ${String(req.side)}`);
    if (!req.clientOrderId || req.clientOrderId.length > 128) throw new Error('clientOrderId is required (max 128 characters)');
    const body: Record<string, string> = {
      symbol: req.symbol,
      qty: String(req.qty),
      side: req.side,
      type: req.type,
      time_in_force: 'day',
      client_order_id: req.clientOrderId,
    };
    if (req.type === 'limit') {
      if (!(typeof req.limitPrice === 'number' && Number.isFinite(req.limitPrice) && req.limitPrice > 0)) {
        throw new Error(`limit order needs a positive limitPrice, got ${req.limitPrice}`);
      }
      // sub-penny limits are rejected at or above $1
      body.limit_price = req.limitPrice.toFixed(req.limitPrice >= 1 ? 2 : 4);
    } else if (req.type !== 'market') {
      throw new Error(`unsupported order type: ${String(req.type)}`);
    }
    return (await this.call<AlpacaOrder>('POST', '/v2/orders', body)).json;
  }

  /** The order sent with this id, or undefined if Alpaca never received it. */
  async orderByClientId(clientOrderId: string): Promise<AlpacaOrder | undefined> {
    const path = `/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`;
    const { status, json } = await this.call<AlpacaOrder>('GET', path, undefined, [404]);
    return status === 404 ? undefined : json;
  }

  /**
   * Submit, or return the existing order when this id was already accepted.
   * Safe to call again after a timeout: the lookup comes first.
   */
  async submitOrderOnce(req: AlpacaOrderRequest): Promise<AlpacaOrder> {
    const existing = await this.orderByClientId(req.clientOrderId);
    if (existing) return existing;
    try {
      return await this.submitOrder(req);
    } catch (err) {
      // a concurrent submit with the same id won the race
      if (err instanceof HttpError && err.status === 422) {
        const raced = await this.orderByClientId(req.clientOrderId);
        if (raced) return raced;
      }
      throw err;
    }
  }

  /** Cancels every open order; one result per order attempted. */
  async cancelAllOrders(): Promise<AlpacaCancelResult[]> {
    return (await this.call<AlpacaCancelResult[]>('DELETE', '/v2/orders')).json ?? [];
  }
}
