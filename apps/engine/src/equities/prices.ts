// Daily bars for the equity playbooks: one interface over a chain of sources.
// Bars are ground truth for scoring, so "unknown" is an answer and a guess is
// not: malformed rows are dropped, the unfinished session is dropped, a series
// that stopped updating is refused, and when no source can answer the result is
// undefined together with what was tried.
//
// Sources, checked 2026-12-21 and again 2026-12-29:
// - Alpaca market data (free keys): `adjustment=all` returns bars adjusted for
//   splits and dividends. The default, and the only source used unasked. The
//   free plan answers from the consolidated tape (`feed=sip`) when `end` is at
//   least 15 minutes old; IEX alone carries a small part of the volume, which
//   would shrink every size that is capped by it.
// - Yahoo's chart endpoint answers without a key, but its robots.txt disallows
//   automated access. Off unless the operator opts in (MIDAS_EQUITY_YAHOO).
// - Not used: Stooq's CSV sits behind a browser check, stockanalysis.com's
//   terms forbid automated access, Pyth's equity history needs a key since
//   2026-08-26, Tiingo/FMP/EODHD/Alpha Vantage/OHLC.io need a key, Cboe's
//   delayed quotes turn automated clients away, and Stocklake's keyless tier
//   excludes automated trading systems in its terms.
import { config } from '../config';
import { logger } from '../log';
import { defaultFetch, fetchText, type FetchLike } from './http';

const log = logger('prices');
const DAY_MS = 86_400_000;

export interface PriceBar {
  /** session date at 00:00 UTC */
  tMs: number;
  /** adjusted for splits and dividends, like the rest of the bar */
  open: number;
  high: number;
  low: number;
  close: number;
  /** shares; 0 when the source has none */
  volume: number;
}

export interface PriceOptions {
  fetch?: FetchLike;
  /** inclusive UTC range */
  fromMs?: number;
  toMs?: number;
  timeoutMs?: number;
  /** clock, for tests */
  nowMs?: number;
}

export interface PriceSource {
  id: string;
  enabled(): boolean;
  /** Raw answer → bars in any order. Throws with a reason when it has none. */
  load(ticker: string, range: { fromMs: number; toMs: number }, fetchFn: FetchLike, timeoutMs?: number): Promise<PriceBar[]>;
}

export interface PriceSeries {
  source: string;
  bars: PriceBar[];
  /** rows the source sent that were not well-formed bars */
  rejected: number;
}

export interface PriceAnswer {
  series?: PriceSeries;
  /** every source asked, with the reason it did not answer */
  tried: { source: string; reason: string }[];
}

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayOf = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);

const wellFormed = (b: PriceBar) =>
  Number.isFinite(b.tMs) &&
  [b.open, b.high, b.low, b.close].every(x => Number.isFinite(x) && x > 0) &&
  // adjusting by a rounded factor can leave the extremes a hair inside the body
  b.high * (1 + 1e-6) >= Math.max(b.open, b.close, b.low) &&
  b.low * (1 - 1e-6) <= Math.min(b.open, b.close) &&
  Number.isFinite(b.volume) &&
  b.volume >= 0;

/** Regular trading ends 16:00 New York, 21:00 UTC at the latest; the closing print follows within minutes. */
const sessionDone = (tMs: number, nowMs: number) => nowMs >= tMs + 21.5 * 3_600_000;

/** Ascending, one bar per date, only finished sessions. */
export function cleanBars(raw: readonly PriceBar[], nowMs: number): { bars: PriceBar[]; rejected: number } {
  const byDate = new Map<number, PriceBar>();
  let rejected = 0;
  for (const b of raw) {
    if (!wellFormed(b) || byDate.has(b.tMs)) rejected++;
    else if (sessionDone(b.tMs, nowMs)) byDate.set(b.tMs, b);
  }
  return { bars: [...byDate.values()].sort((a, b) => a.tMs - b.tMs), rejected };
}

// ───────────────────────── Alpaca ─────────────────────────

interface AlpacaPage {
  bars?: { t: string; o: number; h: number; l: number; c: number; v: number }[] | null;
  next_page_token?: string | null;
}

async function alpacaBars(feed: 'sip' | 'iex', ticker: string, { fromMs, toMs }: { fromMs: number; toMs: number }, fetchFn: FetchLike, timeoutMs?: number): Promise<PriceBar[]> {
  const e = config.equities;
  const out: PriceBar[] = [];
  // the last quarter of an hour of the consolidated tape is not free; a plain date would include it
  const end = Date.now() - toMs < DAY_MS ? new Date(toMs - 16 * 60_000).toISOString() : ymd(toMs);
  let token = '';
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ timeframe: '1Day', start: ymd(fromMs), end, limit: '1000', adjustment: 'all', feed });
    if (token) q.set('page_token', token);
    const { text } = await fetchText(fetchFn, `${e.alpacaDataUrl}/v2/stocks/${encodeURIComponent(ticker)}/bars?${q}`, {
      headers: { 'APCA-API-KEY-ID': e.alpacaKeyId, 'APCA-API-SECRET-KEY': e.alpacaSecretKey },
      timeoutMs,
    });
    const json = JSON.parse(text) as AlpacaPage;
    for (const b of json.bars ?? []) out.push({ tMs: dayOf(String(b.t)), open: Number(b.o), high: Number(b.h), low: Number(b.l), close: Number(b.c), volume: Number(b.v ?? 0) });
    token = json.next_page_token ?? '';
    if (!token) return out;
  }
  // a truncated series would look complete to the caller
  throw new Error('more pages than expected');
}

const alpaca: PriceSource = {
  id: 'alpaca',
  enabled: () => Boolean(config.equities.alpacaKeyId && config.equities.alpacaSecretKey),
  async load(ticker, range, fetchFn, timeoutMs) {
    try {
      return await alpacaBars('sip', ticker, range, fetchFn, timeoutMs);
    } catch (err) {
      if ((err as { status?: number }).status !== 403) throw err;
      // a plan without the consolidated tape: right prices, volume far too low, so sizes err on the small side
      const bars = await alpacaBars('iex', ticker, range, fetchFn, timeoutMs);
      log.warn('bars from IEX only: volume is a fraction of the market', { ticker });
      return bars;
    }
  },
};

// ───────────────────────── Yahoo (opt-in) ─────────────────────────

interface YahooChart {
  chart?: {
    error?: { code?: string; description?: string } | null;
    result?: {
      meta?: { gmtoffset?: number; currency?: string };
      timestamp?: number[];
      events?: { splits?: Record<string, { date: number; numerator: number; denominator: number }> };
      indicators?: { quote?: Record<string, (number | null)[]>[]; adjclose?: { adjclose?: (number | null)[] }[] };
    }[] | null;
  };
}

/**
 * The quote columns are adjusted for splits only and `adjclose` for dividends
 * too, so each bar is scaled by adjclose / close. A listed split whose jump is
 * still in the prices means the adjustment has not been applied yet: refused.
 */
export function parseYahooChart(json: unknown): PriceBar[] {
  const chart = (json as YahooChart)?.chart;
  const r = chart?.result?.[0];
  if (chart?.error || !r) throw new Error(chart?.error?.description ?? chart?.error?.code ?? 'no chart in the answer');
  if (r.meta?.currency && r.meta.currency !== 'USD') throw new Error(`priced in ${r.meta.currency}`);
  const q = r.indicators?.quote?.[0] ?? {};
  const adj = r.indicators?.adjclose?.[0]?.adjclose;
  if (!adj) throw new Error('no adjusted closes');
  const offset = r.meta?.gmtoffset ?? 0;
  const day = (sec: number) => dayOf(new Date((sec + offset) * 1000).toISOString());
  const at = (k: string, i: number) => Number(q[k]?.[i] ?? NaN);
  const bars = (r.timestamp ?? []).map((sec, i): PriceBar => {
    const f = Number(adj[i] ?? NaN) / at('close', i);
    return { tMs: day(sec), open: at('open', i) * f, high: at('high', i) * f, low: at('low', i) * f, close: at('close', i) * f, volume: Number(q.volume?.[i] ?? 0) };
  });
  for (const s of Object.values(r.events?.splits ?? {})) {
    const ratio = s.numerator / s.denominator;
    const i = bars.findIndex(b => b.tMs >= day(s.date));
    if (i < 1 || !(ratio > 0) || ratio === 1) continue;
    const jump = Math.log(bars[i - 1].close / bars[i].open);
    if (Math.abs(jump - Math.log(ratio)) < Math.abs(jump)) throw new Error(`${s.numerator}:${s.denominator} split of ${ymd(day(s.date))} not adjusted`);
  }
  return bars;
}

const yahoo: PriceSource = {
  id: 'yahoo',
  enabled: () => config.equityPrices.yahoo,
  async load(ticker, { fromMs, toMs }, fetchFn, timeoutMs) {
    const symbol = ticker.replace('.', '-');
    const q = new URLSearchParams({ period1: String(Math.floor(fromMs / 1000)), period2: String(Math.floor(toMs / 1000)), interval: '1d', events: 'div,split' });
    const { text } = await fetchText(fetchFn, `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${q}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; research)' },
      timeoutMs,
      accept: [404],
    });
    return parseYahooChart(JSON.parse(text));
  },
};

export const PRICE_SOURCES: readonly PriceSource[] = [alpaca, yahoo];

// ───────────────────────── chain ─────────────────────────

/** First source with a sound, current series for `ticker`; no series when none has one. Never throws. */
export async function loadBars(ticker: string, opts: PriceOptions = {}, sources: readonly PriceSource[] = PRICE_SOURCES): Promise<PriceAnswer> {
  const nowMs = opts.nowMs ?? Date.now();
  const toMs = Math.min(opts.toMs ?? nowMs, nowMs);
  const fromMs = opts.fromMs ?? toMs - 365 * DAY_MS;
  const symbol = ticker.trim().toUpperCase();
  const tried: PriceAnswer['tried'] = [];
  for (const s of sources) {
    if (!s.enabled()) {
      tried.push({ source: s.id, reason: 'not enabled' });
      continue;
    }
    try {
      const { bars, rejected } = cleanBars(await s.load(symbol, { fromMs, toMs }, opts.fetch ?? defaultFetch, opts.timeoutMs), nowMs);
      const last = bars.at(-1);
      if (!last) throw new Error('no finished sessions in range');
      const age = Math.floor((toMs - last.tMs) / DAY_MS);
      if (age > config.equityPrices.maxStaleDays) throw new Error(`stale: last bar ${ymd(last.tMs)}`);
      if (rejected) log.warn('rejected rows', { ticker: symbol, source: s.id, rejected, kept: bars.length });
      return { series: { source: s.id, bars, rejected }, tried };
    } catch (err) {
      tried.push({ source: s.id, reason: String((err as Error)?.message ?? err).slice(0, 160) });
    }
  }
  log.warn('no bars', { ticker: symbol, tried: tried.map(t => `${t.source}: ${t.reason}`).join('; ') });
  return { tried };
}

/** Bars only, ascending; an empty array means "unknown", never "no change". */
export async function fetchDailyBars(ticker: string, opts: PriceOptions = {}): Promise<PriceBar[]> {
  return (await loadBars(ticker, opts)).series?.bars ?? [];
}
