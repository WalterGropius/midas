// Every price, filing and listing here is SYNTHETIC, built to have a known
// answer. These tests show that the replay is honest, not that a rule works.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DailyBar } from '@midas/core';
import {
  asOfFetch,
  equityTable,
  fullHistoryFetch,
  historyLoader,
  ipoIdeas,
  linkHistory,
  measureTrades,
  missingInputs,
  replayAccount,
  runEquityBacktest,
  Tape,
  type HistoryLoader,
  type Idea,
  type Replay,
  type TickerHistory,
  type Trade,
} from '../src/equities/backtest';
import { config } from '../src/config';
import type { FetchLike } from '../src/equities/http';
import { HttpError } from '../src/util/async';
import type { PriceSource } from '../src/equities/prices';

const DAY = 86_400_000;
const D = (s: string) => Date.parse(`${s}T00:00:00Z`);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const weekdays = (from: string, to: string) => {
  const out: number[] = [];
  for (let t = D(from); t <= D(to); t += DAY) if (![0, 6].includes(new Date(t).getUTCDay())) out.push(t);
  return out;
};
/** Bars that open where the last session closed. */
const barsOf = (days: number[], close: (i: number) => number, volume = 1e6): DailyBar[] =>
  days.map((tMs, i) => {
    const [o, c] = [close(Math.max(0, i - 1)), close(i)];
    return { tMs, open: o, high: Math.max(o, c) * 1.001, low: Math.min(o, c) * 0.999, close: c, volume };
  });
const history = (bars: DailyBar[], printed: [number, number][] = []): TickerHistory => ({ source: 'synthetic', bars, printed: new Map(printed) });
const wobble = (i: number) => 1 + 0.004 * Math.sin(i * 1.7);

const saved = { ...config.equities };
beforeEach(() => void Object.assign(config.equities, { secUserAgent: 'test contact@example.com', suppliers: ['SUP'], benchmark: 'SPY', horizonDays: 21, equityUsd: 10_000 }));
afterEach(() => void Object.assign(config.equities, saved));

// ── a synthetic SEC: one supplier, one customer

const row = (form: string, date: string, n: number) => ({ form, filingDate: date, reportDate: date, accessionNumber: `0000000001-${date.slice(2, 4)}-${String(n).padStart(6, '0')}`, primaryDocument: `f${n}.htm` });
const columns = (rows: ReturnType<typeof row>[]) => Object.fromEntries(['form', 'filingDate', 'reportDate', 'accessionNumber', 'primaryDocument'].map(k => [k, rows.map(r => r[k as keyof typeof r])]));
const sec =
  (rows: ReturnType<typeof row>[], docs: Record<string, string> = {}): FetchLike =>
  async url => {
    const doc = Object.keys(docs).find(k => url.includes(k));
    const body = url.includes('company_tickers.json')
      ? JSON.stringify({ 0: { cik_str: 1, ticker: 'SUP', title: 'Supplier Inc' }, 1: { cik_str: 2, ticker: 'CUS', title: 'Buyerco Holdings Inc' }, 2: { cik_str: 3, ticker: 'NEW', title: 'Newcomer Inc' } })
      : url.includes('/submissions/CIK')
        ? JSON.stringify({ cik: '1', filings: { recent: columns(rows), files: [] } })
        : doc
          ? docs[doc]
          : url.includes('/Archives/edgar/data/')
            ? '<p>Sales to Buyerco Holdings Inc. accounted for 40% of our net revenue.</p>'
            : undefined;
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? '' };
  };

describe('look-ahead', () => {
  const days = weekdays('2019-06-03', '2021-12-31');
  // the customer jumps every 60 sessions and the supplier follows a month later
  const jump = (lag: number) => (i: number) => 50 * 1.12 ** Math.floor((i + 60 - lag) / 60) * wobble(i);
  const world = (after = Infinity): HistoryLoader => {
    const bend = (bars: DailyBar[]) => bars.map(b => (b.tMs > after ? { ...b, open: b.open / 3, high: b.high / 3, low: b.low / 3, close: b.close / 3 } : b));
    const all: Record<string, TickerHistory> = { SPY: history(barsOf(days, i => 300 * wobble(i))), CUS: history(bend(barsOf(days, jump(0)))), SUP: history(bend(barsOf(days, jump(30)))) };
    return async t => all[t];
  };
  const run = async (filed: string, history = world()) =>
    (await runEquityBacktest('equity-supply', { fromMs: D('2020-01-01'), toMs: D('2021-12-31') }, { history, fetch: sec([row('10-K', filed, 1)]), paceMs: 0 })).detail;

  it('moving a filing date later removes the trades before that date, and only those', async () => {
    const early = await run('2020-02-03');
    const late = await run('2020-12-01');
    const bought = (d: typeof early) => d.trades.map(t => String(t[1]));
    expect(bought(early).filter(d => d <= '2020-12-01').length).toBeGreaterThan(2);
    expect(bought(late).length).toBeGreaterThan(1);
    expect(bought(late).every(d => d > '2020-12-01')).toBe(true);
    expect(bought(early).every(d => d > '2020-02-03')).toBe(true);
    // once both filings are out the trades agree, until the earlier link passes the live age limit of 548 days
    const both = (d: typeof early) => bought(d).filter(x => x > '2021-02-01' && x < iso(D('2020-02-04') + 548 * DAY));
    expect(both(late).length).toBeGreaterThan(1);
    expect(both(early)).toEqual(both(late));
  });

  it('prices after a day change nothing that was decided by then', async () => {
    const cut = '2021-03-01';
    const [a, b] = [await run('2020-02-03'), await run('2020-02-03', world(D(cut)))];
    const until = (d: typeof a) => d.trades.filter(t => String(t[2]) <= cut);
    expect(until(a).length).toBeGreaterThan(2);
    expect(until(b)).toEqual(until(a));
    expect(b.trades).not.toEqual(a.trades);
  });

  it('gives the reader only filings that were public', async () => {
    const f = sec([row('10-K', '2021-03-01', 2), row('10-K', '2020-03-02', 1)]);
    const seen = async (at: string) => JSON.parse(await (await asOfFetch(f, D(at))('https://data.sec.gov/submissions/CIK0000000001.json')).text()).filings.recent;
    expect((await seen('2020-03-02')).filingDate).toEqual([]);
    expect((await seen('2020-03-03')).filingDate).toEqual(['2020-03-02']);
    expect((await seen('2021-03-02')).accessionNumber).toHaveLength(2);
  });
});

describe('link history', () => {
  it('rebuilds every link with the date of its own filing', async () => {
    const rows = [row('10-K', '2021-03-01', 3), row('10-Q', '2020-08-03', 2), row('8-K', '2020-06-01', 9), row('10-K', '2020-03-02', 1)];
    const docs = { 'f3.htm': '<p>Newcomer Inc. accounted for 25% of our net revenue.</p>', 'f2.htm': '<p>Sales to Buyerco Holdings Inc. accounted for 55% of our net revenue. Mystery Partners accounted for 12% of our net revenue.</p>', 'cik-lookup': '' };
    const h = await linkHistory(['sup', 'NOPE'], D('2020-01-01'), D('2021-12-31'), { userAgent: 'test', fetch: sec(rows, docs), delayMs: 0 });
    expect(h.links.map(l => [l.customer, l.revenueShare, iso(l.asOfMs)])).toEqual([
      ['CUS', 0.4, '2020-03-03'],
      ['CUS', 0.55, '2020-08-04'],
      ['NEW', 0.25, '2021-03-02'],
    ]);
    expect(h).toMatchObject({ filings: 3, failed: 0, unresolved: ['Mystery Partners'], silent: ['NOPE'] });
  });

  it('counts a filing it could not read', async () => {
    const f = sec([row('10-Q', '2020-08-03', 2), row('10-K', '2020-03-02', 1)]);
    const broken: FetchLike = async (url, init) => (url.includes('f2.htm') ? { ok: false, status: 404, text: async () => '' } : f(url, init));
    const h = await linkHistory(['SUP'], D('2020-01-01'), D('2021-12-31'), { userAgent: 'test', fetch: broken, delayMs: 0 });
    expect(h).toMatchObject({ filings: 2, failed: 1 });
    expect(h.links).toHaveLength(1);
  });

  it('joins the older filing lists, and fails rather than return half a history', async () => {
    const list = JSON.stringify({ cik: '1', filings: { recent: columns([row('10-K', '2021-03-01', 2)]), files: [{ name: 'CIK0000000001-submissions-001.json', filingTo: '2020-12-31' }, { name: 'old.json', filingTo: '2009-12-31' }] } });
    const f = (ok: boolean): FetchLike => async url => {
      if (url.endsWith('old.json')) throw new Error('not needed');
      const more = url.includes('-submissions-001');
      return { ok: ok || !more, status: ok || !more ? 200 : 503, text: async () => (more ? JSON.stringify(columns([row('10-K', '2020-03-02', 1)])) : list) };
    };
    const url = 'https://data.sec.gov/submissions/CIK0000000001.json';
    expect(JSON.parse(await (await fullHistoryFetch(f(true), D('2018-01-01'), 0)(url)).text()).filings.recent.filingDate).toEqual(['2021-03-01', '2020-03-02']);
    expect((await fullHistoryFetch(f(false), D('2018-01-01'), 0)(url)).status).toBe(503);
  });
});

describe('account replay', () => {
  const days = weekdays('2021-01-04', '2021-06-30');
  const START = days[30];
  const bench = barsOf(days, i => 100 + i);
  const once = (o: Partial<Idea> = {}, more: (now: number) => Idea[] = () => []) => (now: number): Idea[] => [
    ...(now === START + DAY ? [{ ref: 'x', ticker: 'X', enter: true, horizonDays: 5, score: 1, ...o }] : []),
    ...more(now),
  ];
  const go = (x: TickerHistory, ideasAt: (now: number) => Idea[], lastEntryMs = Infinity) =>
    replayAccount({ benchmark: bench, tape: new Tape(new Map([['X', x]])), ideasAt, fromMs: days[0], lastEntryMs, equityUsd: 10_000 });
  const x = barsOf(days, i => 20 * wobble(i));

  it('buys the next open, sells the open after the horizon, and pays both sides', () => {
    const { trades } = go(history(x), once());
    expect(trades).toHaveLength(1);
    const [t] = trades;
    expect([t.entryMs, t.exitMs, t.why]).toEqual([days[31], days[36], 'horizon']);
    const paid = x[31].open * 1.0005;
    const got = x[36].open * 0.9995;
    const net = (got * 0.9999 - paid * 1.0001) / paid;
    expect(t.net).toBeCloseTo(net, 12);
    expect(t.excess).toBeCloseTo(net - (bench[36].open / bench[31].open - 1), 12);
    // 5% of the account at most, in whole shares
    expect(t.stakeUsd).toBeLessThanOrEqual(500);
    expect(t.stakeUsd).toBeGreaterThan(450);
  });

  it('stops, turns around on a newer signal, and enters nothing in the last weeks', () => {
    const fall = history(x.map((b, i) => (i >= 33 ? { ...b, open: b.open * 0.8, high: b.high * 0.8, low: b.low * 0.8, close: b.close * 0.8 } : b)));
    expect(go(fall, once({ stopPrice: 18 })).trades[0]).toMatchObject({ why: 'stop', exitMs: days[34] });
    const turned = once({}, now => (now === days[32] + DAY ? [{ ref: 'y', ticker: 'X', enter: false, horizonDays: 5, score: -0.1 }] : []));
    expect(go(history(x), turned).trades[0]).toMatchObject({ why: 'reversed', exitMs: days[33] });
    expect(go(history(x), once(), START).trades).toEqual([]);
  });

  it('keeps a holding that stopped trading, at its last price', () => {
    const r = go(history(x.slice(0, 34)), once());
    expect(r.trades[0]).toMatchObject({ why: 'delisted', exitMs: days[33] });
    const m = measureTrades(r, 10_000);
    expect(m.delisted).toBe(1);
    expect(m.excessIfDelistedLost).toBeCloseTo(m.excess.mean - m.net.mean - 1, 12);
  });

  it('counts whole shares at the price printed that day', () => {
    const printed = history(x, x.map(b => [b.tMs, b.close * 40]));
    const r = go(printed, once());
    expect(r.trades).toEqual([]);
    expect(r.passed).toEqual({ 'name-cap allows less than one share': 1 });
  });
});

describe('measurement', () => {
  const trade = (m: number, excess: number): Trade => ({ ticker: 'X', entryMs: Date.UTC(2020, m, 6), exitMs: Date.UTC(2020, m, 27), why: 'horizon', stakeUsd: 500, net: excess, excess });
  const replay = (trades: Trade[], values = [1, 1.1, 0.99, 1.2]): Replay => ({ trades, passed: {}, curve: values.map((value, i) => ({ tMs: Date.UTC(2020 + i, 0, 1), value })) });

  it('says "no edge shown" whenever the interval includes zero', () => {
    const noise = measureTrades(replay(Array.from({ length: 60 }, (_, i) => trade(i % 30, i % 2 ? 0.05 : -0.048))), 10_000);
    expect(noise.excess.mean).toBeGreaterThan(0);
    expect(noise.excess.low).toBeLessThan(0);
    expect(noise.verdict).toBe('no edge shown');
    const steady = (sign: number) => measureTrades(replay(Array.from({ length: 60 }, (_, i) => trade(i % 30, sign * (0.02 + 0.001 * (i % 7))))), 10_000);
    expect([steady(1).verdict, steady(-1).verdict]).toEqual(['edge', 'loses']);
  });

  it('gives no interval for trades from a few months, however many there are', () => {
    const m = measureTrades(replay(Array.from({ length: 200 }, (_, i) => trade(i % 3, 0.05))), 10_000);
    expect(m).toMatchObject({ trades: 200, months: 3, intervals: false, verdict: 'too little data' });
    expect(measureTrades(replay([]), 10_000)).toMatchObject({ trades: 0, verdict: 'too little data', hitRate: 0 });
  });

  it('measures drawdown from the peak and turnover per year', () => {
    const m = measureTrades(replay([trade(0, 0), trade(1, 0)]), 10_000);
    expect(m.maxDrawdown).toBeCloseTo(0.1, 12);
    expect(m.turnover).toBeCloseTo((2 * 1000) / 10_000 / 3, 2);
  });
});

describe('IPO replay', () => {
  const days = weekdays('2021-03-01', '2021-08-31');
  const list = days.indexOf(D('2021-04-07'));
  // five quiet sessions, then a breakout on twice the volume
  const ipoBars = (k = 1, breakout = 8): DailyBar[] =>
    days.slice(list).map((tMs, i) => {
      const c = (i < breakout ? 20 + 0.2 * (i % 2) : 23 + 0.1 * i) * k;
      return { tMs, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: (i === breakout ? 3e6 : 1e6) / k };
    });
  const listing = { ticker: 'IPO', listDateMs: D('2021-04-07'), offerPrice: 18 };
  const first = (h: TickerHistory, offerPrice: number) => {
    const at = ipoIdeas([{ ...listing, offerPrice }], new Tape(new Map([['IPO', h]])), 21);
    return days.map(t => ({ t, ideas: at(t + DAY) })).filter(x => x.ideas.length);
  };

  it('gives one verdict per listing, on the breakout and never in the first sessions', () => {
    const v = first(history(ipoBars()), 18);
    expect(v).toHaveLength(1);
    expect(iso(v[0].t)).toBe(iso(days[list + 8]));
    expect(v[0].ideas[0]).toMatchObject({ enter: true, horizonDays: 21 });
    expect(first(history(ipoBars()), 30)[0].ideas[0].enter).toBe(false);
  });

  it('compares the offer price with the price printed then, not with one adjusted by a later split', () => {
    // a 1:10 reverse split years later multiplies every old bar by ten
    const bars = ipoBars(10);
    const printed = bars.map((b): [number, number] => [b.tMs, b.close / 10]);
    expect(first(history(bars, printed), 30)[0].ideas[0].enter).toBe(false);
    expect(first(history(bars, printed), 18)[0].ideas[0].enter).toBe(true);
  });

  const calendar = async (bars: DailyBar[]) => {
    const month = (m: string) => (m === '2021-04' ? [['IPO', '4/07/2021'], ['GONE', '4/08/2021'], ['LATE', '4/09/2021']] : []).map(([t, d]) => ({ dealID: t, proposedTickerSymbol: t, companyName: t, proposedSharePrice: '18.00', pricedDate: d }));
    const fetch: FetchLike = async url => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: { priced: { rows: month(new URL(url).searchParams.get('date')!) } }, status: { rCode: 200 } }) });
    const all: Record<string, TickerHistory> = { SPY: history(barsOf(days, i => 400 * wobble(i))), IPO: history(bars), LATE: history(ipoBars().slice(30)) };
    return runEquityBacktest('equity-ipo', { fromMs: D('2021-03-01'), toMs: D('2021-08-31') }, { history: async t => all[t], fetch, paceMs: 0 });
  };

  it('runs end to end from the calendar, one listing at a time', async () => {
    const { run, detail } = await calendar(ipoBars(1, 22));
    expect(detail.coverage).toMatchObject({ listed: 3, replayed: 1, withoutPrices: 1, startsLate: 1 });
    expect(detail.trades).toHaveLength(1);
    expect(detail.trades[0].slice(0, 2)).toEqual(['IPO@2021-04-07', iso(days[list + 23])]);
    expect(run).toMatchObject({ strategy: 'equity-ipo', trades: 1, markets: 1, pnlLowUsd: undefined });
    const text = equityTable('equity-ipo', detail);
    expect(text).toContain('TOO LITTLE DATA');
    expect(text).toContain('SHORT HISTORY');
  });

  it('buys a breakout before the 21st session, smaller than an old name, and measures the screen apart', async () => {
    const { run, detail } = await calendar(ipoBars());
    expect(run.trades).toBe(1);
    const old = (await calendar(ipoBars(1, 22))).detail.trades[0];
    expect(detail.trades[0][4]).toBeLessThan(Number(old[4]));
    expect(detail.screenAlone).toMatchObject({ trades: 1, verdict: 'too little data' });
    expect(equityTable('equity-ipo', detail)).toContain('the engine does NOT trade this');
  });
});

describe('price history', () => {
  const urls: string[] = [];
  const source = (id: string, body: () => DailyBar[]): PriceSource => ({
    id,
    enabled: () => true,
    async load(_t, _r, f) {
      await f('https://data.alpaca.markets/v2/stocks/X/bars?feed=iex&adjustment=all');
      return body().map(b => ({ ...b, volume: b.volume ?? 0 }));
    },
  });
  const fetch: FetchLike = async url => (urls.push(url), { ok: true, status: 200, text: async () => '' });
  const old = barsOf(weekdays('2019-01-01', '2019-02-01'), () => 10);

  it('keeps a series that ended long ago and asks for the tape, the symbol of the day and printed prices', async () => {
    const load = historyLoader({ fetch, sources: [source('alpaca', () => old)], paceMs: 0 });
    const h = (await load('x', D('2019-01-01'), D('2020-01-01'), D('2019-01-04')))!;
    expect(h.bars).toHaveLength(old.length);
    expect(h.printed.get(old[0].tMs)).toBe(10);
    const q = urls.map(u => new URL(u).searchParams);
    expect(q.map(p => [p.get('feed'), p.get('adjustment'), p.get('asof')])).toEqual([['sip', 'all', '2019-01-04'], ['sip', 'raw', '2019-01-04']]);
  });

  it('tells an unknown name from an outage', async () => {
    const none = historyLoader({ fetch, sources: [source('a', () => [])], paceMs: 0 });
    expect(await none('x', 0, DAY)).toBeUndefined();
    const down: PriceSource = { id: 'b', enabled: () => true, load: async () => { throw new HttpError('no access', 403); } };
    await expect(historyLoader({ fetch, sources: [down], paceMs: 0 })('x', 0, DAY)).rejects.toThrow('no access');
  });

  it('names what is missing instead of running on nothing', () => {
    Object.assign(config.equities, { alpacaKeyId: '', alpacaSecretKey: '', secUserAgent: '' });
    expect(missingInputs('equity-supply', []).map(m => m.split(':')[0])).toEqual(['daily prices', 'filings', 'suppliers']);
    expect(missingInputs('equity-ipo')).toHaveLength(1);
    Object.assign(config.equities, { alpacaKeyId: 'k', alpacaSecretKey: 's', secUserAgent: 'u' });
    expect(missingInputs('equity-supply', ['SUP'])).toEqual([]);
  });
});
