import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildTickerIndex,
  extractCustomerMentions,
  fetchCustomerLinks,
  filingText,
  latestFilings,
  loadTickerIndex,
  normalizeCompanyName,
  parseSubmissions,
  parseTickerFile,
  resolveCustomer,
} from '../src/equities/edgar';
import { fetchIpoCalendar, parseIpoCalendar, parseUsDate, toIpoRecord } from '../src/equities/ipo-calendar';
import { fetchDailyBars, parseStooqCsv, stooqSymbol } from '../src/equities/prices';
import { ALPACA_PAPER_URL, AlpacaClient, num } from '../src/equities/alpaca';
import type { FetchLike } from '../src/equities/http';

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/equities/${name}`, import.meta.url)), 'utf8');

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** Answers from the first route whose key is contained in the URL; records every call. */
function fakeFetch(routes: Record<string, string | { status: number; body: string }>) {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body as string | undefined });
    const key = Object.keys(routes).find(k => url.includes(k));
    const hit = key === undefined ? { status: 404, body: 'not found' } : routes[key];
    const { status, body } = typeof hit === 'string' ? { status: 200, body: hit } : hit;
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  };
  return { fetchFn, calls };
}

const UA = 'midas-research contact@example.com';

describe('EDGAR tickers and names', () => {
  const index = buildTickerIndex(parseTickerFile(JSON.parse(fixture('sec-company-tickers.trimmed.json'))));

  it('parses the SEC ticker file', () => {
    expect(index.byTicker.get('SWKS')).toEqual({ ticker: 'SWKS', cik: 4127, title: 'SKYWORKS SOLUTIONS, INC.' });
    expect(parseTickerFile(null)).toEqual([]);
    expect(parseTickerFile({ 0: { ticker: 'X' }, 1: { cik_str: 'abc', ticker: 'Y' } })).toEqual([]);
  });

  it('normalizes legal forms but nothing else', () => {
    expect(normalizeCompanyName('Cisco Systems, Inc.')).toBe('cisco systems');
    expect(normalizeCompanyName('AMAZON COM INC')).toBe(normalizeCompanyName('Amazon.com, Inc.'));
    expect(normalizeCompanyName('The Example Company, L.P.')).toBe('example');
    expect(normalizeCompanyName('Apple Hospitality REIT, Inc.')).not.toBe(normalizeCompanyName('Apple'));
  });

  it('resolves only exact normalized names; share classes are one company', () => {
    expect(resolveCustomer('Apple', index)?.ticker).toBe('AAPL');
    expect(resolveCustomer('NVIDIA Corporation', index)?.ticker).toBe('NVDA');
    expect(resolveCustomer('Alphabet Inc.', index)?.ticker).toBe('GOOGL');
    expect(resolveCustomer('Amazon', index)).toBeUndefined();
    expect(resolveCustomer('Google', index)).toBeUndefined();
    expect(resolveCustomer('Amazon', index, { amazon: 'AMZN' })?.ticker).toBe('AMZN');
    expect(resolveCustomer('Amazon', index, { amazon: 'NOPE' })).toBeUndefined();
  });

  it('refuses a name carried by two different companies', () => {
    const two = buildTickerIndex([
      { ticker: 'AAA', cik: 1, title: 'Acme Corp' },
      { ticker: 'BBB', cik: 2, title: 'ACME INC' },
    ]);
    expect(resolveCustomer('Acme', two)).toBeUndefined();
  });
});

describe('EDGAR filings', () => {
  it('finds the latest 10-K and 10-Q and dates them one day after filing', () => {
    const all = parseSubmissions(JSON.parse(fixture('sec-submissions-SWKS.trimmed.json')));
    expect(all.map(f => f.form)).toEqual(['10-K', '10-Q', '10-Q']);
    expect(all[0]).toMatchObject({
      cik: 4127,
      accession: '0000004127-26-000055',
      filingDate: '2026-11-10',
      asOfMs: Date.UTC(2026, 10, 11),
      url: 'https://www.sec.gov/Archives/edgar/data/4127/000000412726000055/swks-20261002.htm',
    });
    expect(parseSubmissions({})).toEqual([]);
    expect(parseSubmissions({ cik: '1', filings: { recent: { form: ['10-K'], accessionNumber: ['bad'], filingDate: ['2026-01-01'], primaryDocument: ['x.htm'] } } })).toEqual([]);
  });

  it('asks data.sec.gov with a zero-padded CIK and the caller User-Agent', async () => {
    const { fetchFn, calls } = fakeFetch({ 'CIK0000004127.json': fixture('sec-submissions-SWKS.trimmed.json') });
    const got = await latestFilings(4127, { userAgent: UA, fetch: fetchFn, delayMs: 0 });
    expect(got['10-K']?.filingDate).toBe('2026-11-10');
    expect(got['10-Q']?.filingDate).toBe('2026-07-28');
    expect(calls[0].url).toBe('https://data.sec.gov/submissions/CIK0000004127.json');
    expect(calls[0].headers['User-Agent']).toBe(UA);
    await expect(loadTickerIndex({ userAgent: ' ', fetch: fetchFn })).rejects.toThrow(/User-Agent/);
  });

  it('spaces requests out', async () => {
    const { fetchFn } = fakeFetch({ 'CIK0000004127.json': fixture('sec-submissions-SWKS.trimmed.json') });
    const t0 = Date.now();
    const opts = { userAgent: UA, fetch: fetchFn, delayMs: 40 };
    await Promise.all([latestFilings(4127, opts), latestFilings(4127, opts), latestFilings(4127, opts)]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(75);
  });
});

describe('customer-concentration extraction', () => {
  const mentions = (name: string) => extractCustomerMentions(filingText(fixture(name)));

  it('reads a named customer through an interposed clause and takes the latest year', () => {
    const m = mentions('sec-10k-SWKS.excerpt.htm');
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ name: 'Apple', revenueShare: 0.61, year: 2026 });
    expect(m[0].evidence).toMatch(/^During fiscal 2026.*in the aggregate accounted for 61%, 67%, and 69% of the Company’s net revenue, respectively\.$/);
  });

  it('pairs a list of names with "respectively" figures and drops last year\'s sentence', () => {
    const m = mentions('sec-10k-FN.excerpt.htm');
    expect(m.filter(x => x.name).map(x => [x.name, x.revenueShare])).toEqual([
      ['Cisco Systems Inc', 0.199],
      ['NVIDIA Corporation', 0.163],
      ['Nokia Corporation', 0.107],
      ['Amazon.com Inc', 0.105],
    ]);
    expect(m.filter(x => !x.name)).toMatchObject([{ aggregate: true, revenueShare: 0.574 }]);
  });

  it('records unnamed customers as unnamed and ignores geography and purchases', () => {
    const m = mentions('sec-10k-SMCI.excerpt.htm');
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ revenueShare: 0.281, count: 1, year: 2026 });
    expect(m[0].name).toBeUndefined();
  });

  it('handles the common sentence shapes', () => {
    const one = (s: string) => extractCustomerMentions(s);
    expect(one('Sales to Acme Corp. represented approximately 15% of our net sales.')).toMatchObject([{ name: 'Acme Corp', revenueShare: 0.15 }]);
    expect(one('One customer accounted for 23% of net revenue.')).toMatchObject([{ revenueShare: 0.23, count: 1 }]);
    expect(one('One customer accounted for 23% of net revenue.')[0].name).toBeUndefined();
    expect(one('In fiscal 2025, two customers accounted for 14% and 11% of total revenue, respectively.')).toMatchObject([
      { revenueShare: 0.14, count: 1 },
      { revenueShare: 0.11, count: 1 },
    ]);
    expect(one('Our five largest customers accounted for approximately 37% of our net revenue.')).toMatchObject([{ revenueShare: 0.37, count: 5, aggregate: true }]);
    expect(one('The Company had one end customer, Acme Inc., who represented approximately 91 percent, 89 percent, and 87 percent, of total net sales in fiscal years 2026, 2025, and 2024, respectively.')).toMatchObject([
      { name: 'Acme Inc', revenueShare: 0.91, year: 2026 },
    ]);
  });

  it('does not mistake thresholds, costs or other ratios for a customer share', () => {
    const none = (s: string) => expect(extractCustomerMentions(s)).toEqual([]);
    none('We had one customer account for 10% or more of our net sales in fiscal year 2026.');
    none('No customer accounted for more than 10% of our revenue.');
    none('Purchases from Ablecom and Compuware accounted for a combined 2.1% of cost of sales.');
    none('Our purchases of products from Ablecom represented 2.1% of our cost of sales.');
    none('Hanley accounted for 3.3% of total assets and less than 1.0% of net revenue.');
    none('Sales to customers located outside of the United States represented 29.1% of net sales.');
    none('Revenues from data center products represented 47.9% of our revenues.');
    none('Acme accounted for 140% of our revenue.');
  });

  it('turns a filing into links, unresolved names and unnamed customers', async () => {
    const { fetchFn, calls } = fakeFetch({
      'company_tickers.json': fixture('sec-company-tickers.trimmed.json'),
      'CIK0001408710.json': fixture('sec-submissions-FN.trimmed.json'),
      '/Archives/edgar/data/1408710/': fixture('sec-10k-FN.excerpt.htm'),
    });
    const res = (await fetchCustomerLinks('fn', { userAgent: UA, fetch: fetchFn, delayMs: 0 }))!;
    expect(res.filing).toMatchObject({ form: '10-K', accession: '0001408710-26-000028', filingDate: '2026-08-18' });
    expect(res.links.map(l => [l.customer, l.revenueShare])).toEqual([
      ['CSCO', 0.199],
      ['NVDA', 0.163],
      ['NOK', 0.107],
      ['AMZN', 0.105],
    ]);
    expect(res.links[0]).toMatchObject({
      supplier: 'FN',
      asOfMs: Date.UTC(2026, 7, 19),
      source: 'edgar:0001408710-26-000028',
      accession: '0001408710-26-000028',
      form: '10-K',
    });
    expect(res.links[0].evidence).toContain('contributed 19.9%, 16.3%, 10.7% and 10.5%');
    expect(res.unresolved).toEqual([]);
    expect(res.unnamed).toHaveLength(1);
    expect(calls.map(c => new URL(c.url).host)).toEqual(['www.sec.gov', 'data.sec.gov', 'www.sec.gov']);
    expect(calls.every(c => c.headers['User-Agent'] === UA)).toBe(true);
  });

  it('returns an unmatched name as unresolved, never as a link', async () => {
    const tickers = JSON.stringify({ 0: { cik_str: 4127, ticker: 'SWKS', title: 'SKYWORKS SOLUTIONS, INC.' }, 1: { cik_str: 9, ticker: 'APLE', title: 'Apple Hospitality REIT, Inc.' } });
    const { fetchFn } = fakeFetch({
      'company_tickers.json': tickers,
      'CIK0000004127.json': fixture('sec-submissions-SWKS.trimmed.json'),
      '/Archives/edgar/data/4127/': fixture('sec-10k-SWKS.excerpt.htm'),
    });
    const res = (await fetchCustomerLinks('SWKS', { userAgent: UA, fetch: fetchFn, delayMs: 0 }))!;
    expect(res.links).toEqual([]);
    expect(res.unresolved).toMatchObject([{ name: 'Apple', revenueShare: 0.61 }]);
    expect(await fetchCustomerLinks('ZZZZ', { userAgent: UA, fetch: fetchFn, delayMs: 0 })).toBeUndefined();
  });
});

describe('IPO calendar', () => {
  it('parses priced, filed and withdrawn rows with numeric prices and dates', () => {
    const cal = parseIpoCalendar(JSON.parse(fixture('nasdaq-ipo-calendar-2026-11.trimmed.json')));
    expect(cal.priced).toHaveLength(3);
    expect(cal.upcoming).toEqual([]);
    const wwb = cal.priced.find(p => p.ticker === 'WWB')!;
    expect(wwb).toMatchObject({ status: 'priced', offerPrice: 17, shares: 10_294_117, dollarValue: 174_999_989, dateMs: Date.UTC(2026, 10, 13), exchange: 'NASDAQ Global' });
    expect(cal.priced.map(p => p.dateMs)).toEqual([...cal.priced.map(p => p.dateMs)].sort((a, b) => a - b));
    expect(cal.filed).toHaveLength(3);
    expect(cal.filed.find(f => f.company === 'Indrocorp Technologies Inc.')).toMatchObject({ ticker: undefined, offerPrice: undefined, dateMs: Date.UTC(2026, 10, 25) });
    expect(cal.withdrawn[0].filedMs).toBeLessThan(cal.withdrawn[0].dateMs);
    expect(toIpoRecord(wwb)).toEqual({ ticker: 'WWB', listDateMs: Date.UTC(2026, 10, 13), offerPrice: 17 });
    expect(toIpoRecord(cal.filed[0])).toBeUndefined();
  });

  it('parses upcoming rows and price ranges', () => {
    const cal = parseIpoCalendar(JSON.parse(fixture('nasdaq-ipo-calendar-2026-12.trimmed.json')));
    expect(cal.upcoming).toMatchObject([{ status: 'upcoming', ticker: 'KACQU', offerPrice: 10, dateMs: Date.UTC(2026, 11, 16) }]);
    const ranged = parseIpoCalendar({ data: { upcoming: { upcomingTable: { rows: [{ companyName: 'X', proposedSharePrice: '14.00-16.00', expectedPriceDate: '1/05/2027' }] } } } });
    expect(ranged.upcoming[0]).toMatchObject({ offerPrice: 15, priceLow: 14, priceHigh: 16, dateMs: Date.UTC(2027, 0, 5) });
  });

  it('drops rows without a real date and tolerates missing sections', () => {
    expect(parseUsDate('2/30/2026')).toBeUndefined();
    expect(parseUsDate('2026-02-03')).toBeUndefined();
    const cal = parseIpoCalendar({ data: { priced: { rows: [{ companyName: 'X', pricedDate: 'TBD', proposedSharePrice: '10' }, null] }, filed: null } });
    expect(cal).toEqual({ priced: [], upcoming: [], filed: [], withdrawn: [] });
    expect(parseIpoCalendar(undefined)).toEqual({ priced: [], upcoming: [], filed: [], withdrawn: [] });
  });

  it('fetches one month with the caller headers and throws when there is no data', async () => {
    const { fetchFn, calls } = fakeFetch({ 'date=2026-11': fixture('nasdaq-ipo-calendar-2026-11.trimmed.json'), 'date=2026-10': '{"data":null,"status":{"rCode":400}}' });
    const cal = await fetchIpoCalendar('2026-11', { userAgent: 'Mozilla/5.0 test', fetch: fetchFn });
    expect(cal.priced).toHaveLength(3);
    expect(calls[0].url).toBe('https://api.nasdaq.com/api/ipo/calendar?date=2026-11');
    expect(calls[0].headers).toMatchObject({ 'User-Agent': 'Mozilla/5.0 test', Accept: expect.stringContaining('application/json') });
    await expect(fetchIpoCalendar('2026-10', { userAgent: 'x', fetch: fetchFn })).rejects.toThrow(/no data/);
    await expect(fetchIpoCalendar('2026-13', { userAgent: 'x', fetch: fetchFn })).rejects.toThrow(/YYYY-MM/);
  });
});

describe('daily bars', () => {
  // Stooq's documented CSV layout; the live endpoint answered with a browser check when probed.
  const csv = ['Date,Open,High,Low,Close,Volume', '2026-12-02,101,103,100,102,5000', '2026-12-01,100,102,99,101,4000', '2026-12-03,102,104,101,103,'].join('\r\n');

  it('parses CSV into ascending bars', () => {
    const { bars, rejected, reason } = parseStooqCsv(csv);
    expect(reason).toBeUndefined();
    expect(rejected).toBe(0);
    expect(bars.map(b => b.tMs)).toEqual([Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 2), Date.UTC(2026, 11, 3)]);
    expect(bars[0]).toEqual({ tMs: Date.UTC(2026, 11, 1), open: 100, high: 102, low: 99, close: 101, volume: 4000 });
    expect(bars[2].volume).toBe(0);
  });

  it('rejects malformed rows', () => {
    const bad = [
      'Date,Open,High,Low,Close,Volume',
      '2026-12-01,100,102,99,101,4000',
      '2026-12-01,100,102,99,101,4000', // duplicate date
      '2026-12-02,100,99,98,101,1', // high below close
      '2026-12-03,100,102,101,101,1', // low above open
      '2026-12-04,0,102,99,101,1',
      '2026-12-05,abc,102,99,101,1',
      '12/06/2026,100,102,99,101,1',
      '2026-12-07,100,102,99',
      '2026-12-08,100,102,99,101,-5',
      '2026-12-09,,,,,',
    ].join('\n');
    const { bars, rejected } = parseStooqCsv(bad);
    expect(bars).toHaveLength(1);
    expect(rejected).toBe(9);
    expect(bars.every(b => Object.values(b).every(Number.isFinite))).toBe(true);
  });

  it('explains non-CSV answers instead of parsing them', () => {
    expect(parseStooqCsv('No data')).toEqual({ bars: [], rejected: 0, reason: 'no data for symbol' });
    expect(parseStooqCsv('Exceeded the daily hits limit').reason).toBe('rate limited');
    expect(parseStooqCsv(fixture('stooq-browser-check.trimmed.html')).reason).toMatch(/html instead of csv/);
    expect(parseStooqCsv('').reason).toBe('empty response');
  });

  it('never throws into the caller', async () => {
    const ok = fakeFetch({ 's=aapl.us': csv });
    const bars = await fetchDailyBars('AAPL', { fetch: ok.fetchFn, fromMs: Date.UTC(2026, 11, 1), toMs: Date.UTC(2026, 11, 3) });
    expect(bars).toHaveLength(3);
    expect(ok.calls[0].url).toBe('https://stooq.com/q/d/l/?s=aapl.us&i=d&d1=20261201&d2=20261203');
    expect(await fetchDailyBars('AAPL', { fetch: fakeFetch({ stooq: 'No data' }).fetchFn })).toEqual([]);
    expect(await fetchDailyBars('AAPL', { fetch: fakeFetch({ stooq: { status: 503, body: 'busy' } }).fetchFn })).toEqual([]);
    expect(await fetchDailyBars('AAPL', { fetch: async () => { throw new Error('socket hang up'); } })).toEqual([]);
    expect(stooqSymbol('BRK.B')).toBe('brk-b.us');
    expect(stooqSymbol('spy.us')).toBe('spy.us');
  });
});

describe('Alpaca client', () => {
  const keys = { keyId: 'key-id', secretKey: 'secret' };
  const order = { id: 'o-1', client_order_id: 'midas-1', symbol: 'AAPL', side: 'buy', type: 'market', time_in_force: 'day', status: 'accepted', qty: '3', filled_qty: '0', filled_avg_price: null, limit_price: null };

  it('talks only to the paper endpoint unless allowLive is passed', () => {
    expect(new AlpacaClient(keys)).toMatchObject({ baseUrl: ALPACA_PAPER_URL, paper: true });
    expect(new AlpacaClient({ ...keys, baseUrl: 'https://paper-api.alpaca.markets/' }).paper).toBe(true);
    for (const baseUrl of ['https://api.alpaca.markets', 'https://paper-api.alpaca.markets.evil.example', 'http://paper-api.alpaca.markets', 'https://example.com/paper-api.alpaca.markets']) {
      expect(() => new AlpacaClient({ ...keys, baseUrl })).toThrow(/refusing non-paper/);
    }
    expect(() => new AlpacaClient({ ...keys, baseUrl: 'https://api.alpaca.markets', allowLive: 'yes' as unknown as boolean })).toThrow(/refusing/);
    expect(new AlpacaClient({ ...keys, baseUrl: 'https://api.alpaca.markets', allowLive: true }).paper).toBe(false);
    expect(() => new AlpacaClient({ ...keys, baseUrl: 'http://api.alpaca.markets', allowLive: true })).toThrow(/https/);
    expect(() => new AlpacaClient({ ...keys, baseUrl: 'not a url' })).toThrow(/not a URL/);
    expect(() => new AlpacaClient({ keyId: '', secretKey: '' })).toThrow(/required/);
  });

  it('reads account, positions and clock with the key headers', async () => {
    const { fetchFn, calls } = fakeFetch({
      '/v2/account': JSON.stringify({ id: 'a', status: 'ACTIVE', cash: '100000', equity: '100250.5', buying_power: '200000', trading_blocked: false }),
      '/v2/positions': JSON.stringify([{ asset_id: 'x', symbol: 'AAPL', qty: '3', side: 'long', avg_entry_price: '200.5', market_value: '603', cost_basis: '601.5', unrealized_pl: '1.5', current_price: '201' }]),
      '/v2/clock': JSON.stringify({ timestamp: '2026-12-14T15:00:00-05:00', is_open: true, next_open: '2026-12-15T09:30:00-05:00', next_close: '2026-12-14T16:00:00-05:00' }),
    });
    const c = new AlpacaClient({ ...keys, fetch: fetchFn });
    expect(num((await c.account()).equity)).toBe(100250.5);
    expect((await c.positions())[0].symbol).toBe('AAPL');
    expect((await c.clock()).is_open).toBe(true);
    expect(calls.map(x => `${x.method} ${x.url}`)).toEqual([
      'GET https://paper-api.alpaca.markets/v2/account',
      'GET https://paper-api.alpaca.markets/v2/positions',
      'GET https://paper-api.alpaca.markets/v2/clock',
    ]);
    expect(calls[0].headers).toMatchObject({ 'APCA-API-KEY-ID': 'key-id', 'APCA-API-SECRET-KEY': 'secret' });
    expect(num('abc')).toBeUndefined();
    expect(num(null)).toBeUndefined();
  });

  it('submits day orders with string decimals and the client order id', async () => {
    const { fetchFn, calls } = fakeFetch({ '/v2/orders': JSON.stringify(order) });
    const c = new AlpacaClient({ ...keys, fetch: fetchFn });
    await c.submitOrder({ symbol: 'AAPL', qty: 3, side: 'buy', type: 'market', clientOrderId: 'midas-1' });
    await c.submitOrder({ symbol: 'AAPL', qty: 3, side: 'sell', type: 'limit', limitPrice: 201.256, clientOrderId: 'midas-2' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(calls[0].body!)).toEqual({ symbol: 'AAPL', qty: '3', side: 'buy', type: 'market', time_in_force: 'day', client_order_id: 'midas-1' });
    expect(JSON.parse(calls[1].body!)).toEqual({ symbol: 'AAPL', qty: '3', side: 'sell', type: 'limit', time_in_force: 'day', limit_price: '201.26', client_order_id: 'midas-2' });
  });

  it('refuses malformed orders before any request', async () => {
    const { fetchFn, calls } = fakeFetch({});
    const c = new AlpacaClient({ ...keys, fetch: fetchFn });
    const base = { symbol: 'AAPL', qty: 1, side: 'buy' as const, type: 'market' as const, clientOrderId: 'id' };
    for (const bad of [{ qty: 0 }, { qty: 1.5 }, { qty: NaN }, { qty: Infinity }, { clientOrderId: '' }, { symbol: 'aapl;' }, { type: 'limit' as const }, { type: 'limit' as const, limitPrice: NaN }, { type: 'stop' as never }, { side: 'short' as never }]) {
      await expect(c.submitOrder({ ...base, ...bad })).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });

  it('is idempotent by client order id', async () => {
    const found = fakeFetch({ 'orders:by_client_order_id': JSON.stringify(order) });
    const a = await new AlpacaClient({ ...keys, fetch: found.fetchFn }).submitOrderOnce({ symbol: 'AAPL', qty: 3, side: 'buy', type: 'market', clientOrderId: 'midas 1' });
    expect(a.id).toBe('o-1');
    expect(found.calls.map(x => `${x.method} ${x.url}`)).toEqual(['GET https://paper-api.alpaca.markets/v2/orders:by_client_order_id?client_order_id=midas%201']);

    const fresh = fakeFetch({ 'orders:by_client_order_id': { status: 404, body: '{"code":40410000,"message":"order not found"}' }, '/v2/orders': JSON.stringify(order) });
    const c = new AlpacaClient({ ...keys, fetch: fresh.fetchFn });
    expect(await c.orderByClientId('midas-1')).toBeUndefined();
    await c.submitOrderOnce({ symbol: 'AAPL', qty: 3, side: 'buy', type: 'market', clientOrderId: 'midas-1' });
    expect(fresh.calls.map(x => x.method)).toEqual(['GET', 'GET', 'POST']);
  });

  it('surfaces API errors with their status and cancels all orders', async () => {
    const denied = fakeFetch({ '/v2/account': { status: 401, body: '{"message": "unauthorized."}' }, '/v2/orders': { status: 403, body: '{"code":40310000,"message":"insufficient buying power"}' } });
    const c = new AlpacaClient({ ...keys, fetch: denied.fetchFn });
    await expect(c.account()).rejects.toMatchObject({ status: 401 });
    await expect(c.submitOrder({ symbol: 'AAPL', qty: 1, side: 'buy', type: 'market', clientOrderId: 'x' })).rejects.toMatchObject({ status: 403, body: expect.stringContaining('insufficient buying power') });

    const cancel = fakeFetch({ '/v2/orders': { status: 207, body: JSON.stringify([{ id: 'o-1', status: 200 }]) } });
    expect(await new AlpacaClient({ ...keys, fetch: cancel.fetchFn }).cancelAllOrders()).toEqual([{ id: 'o-1', status: 200 }]);
    expect(cancel.calls[0].method).toBe('DELETE');
  });
});
