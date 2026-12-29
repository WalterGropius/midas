// Listed BTC and ETH options, read from Deribit's public API. One request
// returns every open option of a currency. Verified 2026-12-29:
//   • `mark_iv` is in percent; `underlying_price` is the forward of that expiry;
//     `bid_price` / `ask_price` are null on an empty side. Expiries settle at
//     08:00 UTC. No key is needed.
//   • Their usage policy (docs.deribit.com, read the same day) asks clients not
//     to make "excessive or redundant calls" and may ban an unauthenticated IP
//     that does; it gives no number. Two requests an hour is what we make.
import type { OptionSlice } from '@midas/core';
import { config } from '../config';
import { fetchJson, retry } from '../util/async';

export interface OptionSummary {
  instrument_name: string;
  bid_price: number | null;
  ask_price: number | null;
  mark_iv: number;
  underlying_price: number;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** 'BTC-2JAN27-48000-C' */
function parseName(name: string): { expiryMs: number; strike: number; call: boolean } | undefined {
  const m = /^[A-Z]+-(\d{1,2})([A-Z]{3})(\d{2})-(\d+)-([CP])$/.exec(name);
  const month = m ? MONTHS.indexOf(m[2]) : -1;
  if (!m || month < 0) return undefined;
  return { expiryMs: Date.UTC(2000 + Number(m[3]), month, Number(m[1]), 8), strike: Number(m[4]), call: m[5] === 'C' };
}

/**
 * One smile per expiry. Each strike takes the volatility of its out-of-the-money
 * option, the side that trades, and only where somebody bids and offers it: a
 * mark without quotes behind it is a model's opinion.
 */
export function slicesFrom(rows: OptionSummary[]): OptionSlice[] {
  const byExpiry = new Map<number, OptionSlice>();
  for (const r of rows) {
    const o = parseName(r.instrument_name);
    if (!o || !(r.mark_iv > 0) || !(r.underlying_price > 0) || !r.bid_price || !r.ask_price) continue;
    if (o.call !== o.strike >= r.underlying_price) continue;
    const slice = byExpiry.get(o.expiryMs) ?? { expiryMs: o.expiryMs, forward: r.underlying_price, points: [] };
    slice.points.push({ strike: o.strike, iv: r.mark_iv / 100 });
    byExpiry.set(o.expiryMs, slice);
  }
  return [...byExpiry.values()].filter(s => s.points.length >= 2).sort((a, b) => a.expiryMs - b.expiryMs);
}

export async function fetchSmiles(currency: 'BTC' | 'ETH'): Promise<OptionSlice[]> {
  const url = `${config.optionsImplied.deribitUrl}/public/get_book_summary_by_currency?currency=${currency}&kind=option`;
  const res = await retry(() => fetchJson<{ result?: OptionSummary[] }>(url, { timeoutMs: 20_000 }), { label: 'deribit', attempts: 2 });
  return slicesFrom(res.result ?? []);
}
