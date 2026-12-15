// Daily bars for the equity playbooks, from Stooq's keyless CSV download.
// Bars are ground truth for scoring, so the parser is strict: a row that is
// not a well-formed OHLC bar is dropped, and an answer that is not CSV at all
// ("No data", a rate-limit notice, an HTML browser check) yields no bars and a
// logged reason. The caller sees an empty array and must treat it as "unknown".
import { logger } from '../log';
import { defaultFetch, fetchText, type FetchLike } from './http';

const log = logger('prices');

export interface PriceBar {
  /** session date at 00:00 UTC */
  tMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** shares; 0 when the source has none */
  volume: number;
}

export interface CsvParse {
  bars: PriceBar[];
  rejected: number;
  /** set when the text was not a price CSV at all */
  reason?: string;
}

/** Parses `Date,Open,High,Low,Close,Volume` text into ascending bars, one per date. */
export function parseStooqCsv(text: string): CsvParse {
  const body = text.replace(/^﻿/, '').trim();
  if (!body) return { bars: [], rejected: 0, reason: 'empty response' };
  const lines = body.split(/\r?\n/);
  const header = lines[0].split(',').map(h => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const [d, o, h, l, c, v] = ['date', 'open', 'high', 'low', 'close', 'volume'].map(col);
  if (d < 0 || o < 0 || h < 0 || l < 0 || c < 0) {
    const reason = /^no data/i.test(body)
      ? 'no data for symbol'
      : /limit/i.test(body.slice(0, 300))
        ? 'rate limited'
        : /<html|<!doctype/i.test(body.slice(0, 300))
          ? 'html instead of csv (browser check or error page)'
          : 'unrecognized response';
    return { bars: [], rejected: 0, reason };
  }
  const byDate = new Map<number, PriceBar>();
  let rejected = 0;
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    const tMs = /^\d{4}-\d{2}-\d{2}$/.test(f[d]?.trim() ?? '') ? Date.parse(`${f[d].trim()}T00:00:00Z`) : NaN;
    const [open, high, low, close] = [o, h, l, c].map(i => Number(f[i]?.trim() || NaN));
    const volume = v >= 0 && f[v]?.trim() ? Number(f[v]) : 0;
    const ok =
      Number.isFinite(tMs) &&
      [open, high, low, close].every(x => Number.isFinite(x) && x > 0) &&
      high >= Math.max(open, close, low) &&
      low <= Math.min(open, close) &&
      Number.isFinite(volume) &&
      volume >= 0;
    if (!ok || byDate.has(tMs)) {
      rejected++;
      continue;
    }
    byDate.set(tMs, { tMs, open, high, low, close, volume });
  }
  return { bars: [...byDate.values()].sort((a, b) => a.tMs - b.tMs), rejected };
}

export interface PriceOptions {
  fetch?: FetchLike;
  userAgent?: string;
  /** inclusive UTC range; Stooq takes whole days */
  fromMs?: number;
  toMs?: number;
  timeoutMs?: number;
}

/** "AAPL" → "aapl.us"; share classes use a dash on Stooq ("BRK.B" → "brk-b.us"). */
export function stooqSymbol(ticker: string): string {
  const t = ticker.trim().toLowerCase();
  return /\.[a-z]{1,2}$/.test(t) && !/^[a-z]+\.[ab]$/.test(t) ? t : `${t.replace('.', '-')}.us`;
}

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');

/** Daily bars, ascending. Never throws: any failure is logged and returns []. */
export async function fetchDailyBars(ticker: string, opts: PriceOptions = {}): Promise<PriceBar[]> {
  let url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSymbol(ticker))}&i=d`;
  if (opts.fromMs !== undefined) url += `&d1=${ymd(opts.fromMs)}`;
  if (opts.toMs !== undefined) url += `&d2=${ymd(opts.toMs)}`;
  try {
    const { text } = await fetchText(opts.fetch ?? defaultFetch, url, {
      headers: opts.userAgent ? { 'User-Agent': opts.userAgent } : undefined,
      timeoutMs: opts.timeoutMs,
    });
    const parsed = parseStooqCsv(text);
    if (parsed.reason) log.warn('no bars', { ticker, reason: parsed.reason });
    else if (parsed.rejected) log.warn('rejected rows', { ticker, rejected: parsed.rejected, kept: parsed.bars.length });
    return parsed.bars;
  } catch (err) {
    log.warn('no bars', { ticker, reason: String((err as Error)?.message ?? err) });
    return [];
  }
}
