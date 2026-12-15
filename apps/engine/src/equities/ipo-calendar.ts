// The IPO calendar the IPO playbook starts from: Nasdaq's public calendar
// endpoint, one month per call, covering every US exchange. A priced row gives
// the offer price and pricing date; the first trading day is normally the
// pricing date itself (deals price the evening before) — the playbook only
// needs it to within a day because it never acts in the first sessions.
//
// The endpoint is undocumented and refuses requests without browser-like
// headers, so the shape here is what it returned when probed, parsed
// defensively: a row without a parsable date is dropped, a missing price or
// symbol stays undefined rather than becoming 0 or ''.
import { logger } from '../log';
import { defaultFetch, fetchText, type FetchLike } from './http';

const log = logger('ipo-calendar');

export type IpoStatus = 'priced' | 'upcoming' | 'filed' | 'withdrawn';

export interface IpoListing {
  status: IpoStatus;
  dealId: string;
  /** undefined until a symbol is proposed */
  ticker?: string;
  company: string;
  exchange?: string;
  /** priced: the offer price. upcoming: the proposed price, or the midpoint of a proposed range */
  offerPrice?: number;
  /** upcoming deals marketed in a range */
  priceLow?: number;
  priceHigh?: number;
  shares?: number;
  /** offer amount in USD */
  dollarValue?: number;
  /** priced: pricing date; upcoming: expected date; filed: filing date; withdrawn: withdrawal date — 00:00 UTC */
  dateMs: number;
  /** filed / withdrawn: when the registration was filed */
  filedMs?: number;
}

export interface IpoCalendar {
  priced: IpoListing[];
  upcoming: IpoListing[];
  filed: IpoListing[];
  withdrawn: IpoListing[];
}

const num = (s: unknown): number | undefined => {
  if (typeof s !== 'string' && typeof s !== 'number') return undefined;
  const n = Number(String(s).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** "11/19/2026" or "3/12/2024" → 00:00 UTC of that date. */
export function parseUsDate(s: unknown): number | undefined {
  const m = typeof s === 'string' ? /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s.trim()) : null;
  if (!m) return undefined;
  const [mo, d, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  return back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? ms : undefined;
}

function priceOf(s: unknown): Pick<IpoListing, 'offerPrice' | 'priceLow' | 'priceHigh'> {
  const range = typeof s === 'string' ? /^\s*\$?([\d.]+)\s*-\s*\$?([\d.]+)\s*$/.exec(s) : null;
  if (range) {
    const [lo, hi] = [num(range[1]), num(range[2])];
    return lo && hi && hi >= lo ? { offerPrice: (lo + hi) / 2, priceLow: lo, priceHigh: hi } : {};
  }
  return { offerPrice: num(s) };
}

type Row = Record<string, unknown>;

function rowsOf(table: unknown): Row[] {
  const rows = (table as { rows?: unknown })?.rows;
  return Array.isArray(rows) ? (rows.filter(r => r && typeof r === 'object') as Row[]) : [];
}

function listing(status: IpoStatus, r: Row, dateKey: string): IpoListing | undefined {
  const dateMs = parseUsDate(r[dateKey]);
  const company = typeof r.companyName === 'string' ? r.companyName.trim() : '';
  if (dateMs === undefined || !company) return undefined;
  const ticker = typeof r.proposedTickerSymbol === 'string' ? r.proposedTickerSymbol.trim().toUpperCase() : '';
  return {
    status,
    dealId: String(r.dealID ?? ''),
    ticker: ticker || undefined,
    company,
    exchange: typeof r.proposedExchange === 'string' && r.proposedExchange.trim() ? r.proposedExchange.trim() : undefined,
    ...priceOf(r.proposedSharePrice),
    shares: num(r.sharesOffered),
    dollarValue: num(r.dollarValueOfSharesOffered),
    dateMs,
    filedMs: dateKey === 'filedDate' ? dateMs : parseUsDate(r.filedDate),
  };
}

/** Parses one month of the calendar; sections the API leaves null come back empty. */
export function parseIpoCalendar(json: unknown): IpoCalendar {
  const data = (json as { data?: Record<string, unknown> })?.data ?? {};
  const take = (status: IpoStatus, table: unknown, dateKey: string) => {
    const rows = rowsOf(table);
    const out = rows.map(r => listing(status, r, dateKey)).filter((x): x is IpoListing => x !== undefined);
    if (out.length < rows.length) log.warn('dropped rows', { status, dropped: rows.length - out.length });
    return out.sort((a, b) => a.dateMs - b.dateMs);
  };
  return {
    priced: take('priced', data.priced, 'pricedDate'),
    upcoming: take('upcoming', (data.upcoming as { upcomingTable?: unknown })?.upcomingTable, 'expectedPriceDate'),
    filed: take('filed', data.filed, 'filedDate'),
    withdrawn: take('withdrawn', data.withdrawn, 'withdrawDate'),
  };
}

export interface IpoCalendarOptions {
  fetch?: FetchLike;
  /** must look like a browser or the endpoint does not answer */
  userAgent: string;
  timeoutMs?: number;
}

/** `month` is YYYY-MM. Throws on HTTP or JSON failure — an empty calendar must mean "no IPOs". */
export async function fetchIpoCalendar(month: string, opts: IpoCalendarOptions): Promise<IpoCalendar> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(`month must be YYYY-MM, got ${month}`);
  const { text } = await fetchText(opts.fetch ?? defaultFetch, `https://api.nasdaq.com/api/ipo/calendar?date=${month}`, {
    headers: { 'User-Agent': opts.userAgent, Accept: 'application/json, text/plain, */*' },
    timeoutMs: opts.timeoutMs,
  });
  const json = JSON.parse(text) as { data?: unknown; status?: { rCode?: number } };
  if (!json?.data || (json.status?.rCode !== undefined && json.status.rCode !== 200)) {
    throw new Error(`IPO calendar ${month}: no data (rCode ${json?.status?.rCode ?? 'missing'})`);
  }
  return parseIpoCalendar(json);
}

/** A priced listing as the record `evaluateIpo` in @midas/core expects; undefined without ticker or price. */
export function toIpoRecord(l: IpoListing): { ticker: string; listDateMs: number; offerPrice: number } | undefined {
  if (l.status !== 'priced' || !l.ticker || l.offerPrice === undefined) return undefined;
  return { ticker: l.ticker, listDateMs: l.dateMs, offerPrice: l.offerPrice };
}
