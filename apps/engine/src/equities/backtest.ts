// What recent history says about the two equity playbooks, before anyone trusts
// them. Customer momentum was published on data that ends in the 2000s and the
// IPO base breakout is trading convention; neither is evidence about today.
//
// The replay runs the live rules rather than a copy of them: the filing reader,
// the ranking, the IPO screen, the sizing, the simulated fills and the exits are
// the functions the engine calls. Three things keep the future out:
//   • a filing is read through `asOfFetch`, which hides every filing that was
//     not public yet, so links are what the live reader would have found then;
//   • decisions are taken after each session on bars completed by that moment;
//   • an order fills at the open of the session after the decision.
//
// Nothing is cached on disk and no order is placed. Without a price source or
// an SEC contact it refuses to run: no data is not a result of zero.
import {
  avgDailyDollarVolume,
  clusterBootstrap,
  customerMomentum,
  dailyVolatility,
  equityFee,
  evaluateEquityExit,
  evaluateIpo,
  selectCustomerMomentum,
  simulateFill,
  sizeEquityPosition,
  trailingReturn,
  CUSTOMER_MOMENTUM_DEFAULTS,
  DAY_MS,
  EQUITY_EXECUTION_DEFAULTS,
  EQUITY_SIZING_DEFAULTS,
  IPO_DEFAULTS,
  type DailyBar,
  type Interval,
  type IpoRecord,
  type SupplyLink,
} from '@midas/core';
import type { BacktestRun } from '../backtest/store';
import { config } from '../config';
import { logger } from '../log';
import { HttpError, retry, sleep } from '../util/async';
import { fetchCustomerLinks, loadTickerIndex, parseSubmissions, type EdgarOptions, type TickerIndex } from './edgar';
import { defaultFetch, fetchText, type FetchLike, type HttpResponse } from './http';
import { fetchIpoCalendar, toIpoRecord } from './ipo-calendar';
import { cleanBars, PRICE_SOURCES, type PriceSource } from './prices';

const log = logger('equity-backtest');

export type EquityBacktest = 'equity-supply' | 'equity-ipo';

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayOf = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
/** the live scan reads this much history */
const LOOKBACK_MS = 120 * DAY_MS;
/** as in the live price chain: a series that stopped this long ago is not an answer */
const STALE_MS = 6 * DAY_MS;
/** a holding without a bar for this long has stopped trading */
const GONE_MS = 10 * DAY_MS;
/** fewer months than this and resampling them says nothing about how sure the mean is */
export const MIN_MONTHS = 12;
/** the issue asks for at least this much history */
const WANTED_YEARS = 5;

// ───────────────────────── prices ─────────────────────────

export interface TickerHistory {
  source: string;
  /** adjusted for splits and dividends, ascending */
  bars: DailyBar[];
  /** session → close as it was printed that day; empty when the source cannot say */
  printed: Map<number, number>;
}

/** Bars of one name; undefined = unknown. `asOf` is a date on which the symbol was this company's. */
export type HistoryLoader = (ticker: string, fromMs: number, toMs: number, asOfMs?: number) => Promise<TickerHistory | undefined>;

const isOutage = (err: unknown) => (err instanceof HttpError ? ![400, 404, 422].includes(err.status) : err instanceof TypeError || (err as Error)?.name === 'AbortError');

/**
 * The live price sources, asked for history. Two differences from the live
 * chain. A series that ends early is kept, because dropping it would drop every
 * company that was later delisted. And Alpaca is asked for the consolidated
 * tape instead of IEX alone, which its free plan allows for anything older than
 * 15 minutes and which goes back to 2016 (docs.alpaca.markets, 2026-12-21).
 */
export function historyLoader(o: { fetch?: FetchLike; sources?: readonly PriceSource[]; nowMs?: number; paceMs?: number } = {}): HistoryLoader {
  const base = o.fetch ?? defaultFetch;
  // 200 requests a minute on the free plan
  const paceMs = o.paceMs ?? 320;
  let gate = Promise.resolve();
  const ask =
    (adjustment: 'all' | 'raw', asOfMs?: number): FetchLike =>
    async (url, init) => {
      const turn = gate;
      gate = turn.then(() => sleep(paceMs));
      await turn;
      const u = new URL(url);
      if (u.pathname.startsWith('/v2/stocks/')) {
        u.searchParams.set('feed', 'sip');
        u.searchParams.set('adjustment', adjustment);
        if (asOfMs !== undefined) u.searchParams.set('asof', ymd(asOfMs));
      }
      return base(u.toString(), init);
    };
  return async (ticker, fromMs, toMs, asOfMs) => {
    const nowMs = o.nowMs ?? Date.now();
    const range = { fromMs, toMs: Math.min(toMs, nowMs - DAY_MS) };
    let outage: unknown;
    for (const s of o.sources ?? PRICE_SOURCES) {
      if (!s.enabled()) continue;
      const load = async (adjustment: 'all' | 'raw') =>
        cleanBars(await retry(() => s.load(ticker.toUpperCase(), range, ask(adjustment, asOfMs), 30_000), { label: 'bars' }), nowMs).bars;
      try {
        const bars = await load('all');
        if (bars.length === 0) continue;
        // only Alpaca can be asked for prices as printed
        const printed = s.id === 'alpaca' ? new Map((await load('raw')).map(b => [b.tMs, b.close])) : new Map<number, number>();
        return { source: s.id, bars, printed };
      } catch (err) {
        log.warn('history failed', { ticker, source: s.id, err: String(err).slice(0, 160) });
        if (isOutage(err)) outage = err;
      }
    }
    // "no such name" is an answer; an outage taken for one would thin the sample without a trace
    if (outage) throw outage;
    return undefined;
  };
}

/** Index of the first bar dated at or after `tMs`. */
function lowerBound(bars: readonly DailyBar[], tMs: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].tMs < tMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Everything a decision may know about prices: bars of sessions completed by the moment it asks. */
class Tape {
  constructor(private readonly byTicker: ReadonlyMap<string, TickerHistory>) {}

  between(ticker: string, fromMs: number, asOfMs: number): DailyBar[] {
    const bars = this.byTicker.get(ticker)?.bars ?? [];
    return bars.slice(lowerBound(bars, fromMs), lowerBound(bars, asOfMs - DAY_MS + 1));
  }

  /** What the live scan would have been given; nothing for a name that has stopped trading. */
  live(ticker: string, asOfMs: number): DailyBar[] {
    const w = this.between(ticker, asOfMs - LOOKBACK_MS, asOfMs);
    return w.length && asOfMs - w[w.length - 1].tMs <= STALE_MS + DAY_MS ? w : [];
  }

  /** Adjusted price ÷ printed price that session: brings a price known then into the series' units. */
  factor(ticker: string, bar: DailyBar): number {
    const printed = this.byTicker.get(ticker)?.printed.get(bar.tMs);
    return printed ? bar.close / printed : 1;
  }
}

// ───────────────────────── account replay ─────────────────────────

/** One verdict of a playbook, as the live scan records it in `equity_signal`. */
export interface Idea {
  ref: string;
  ticker: string;
  enter: boolean;
  horizonDays: number;
  /** its sign can turn an open position around; 0 says nothing */
  score: number;
  stopPrice?: number;
}

export interface Trade {
  ticker: string;
  entryMs: number;
  exitMs: number;
  why: 'stop' | 'reversed' | 'horizon' | 'delisted';
  /** dollars bought */
  stakeUsd: number;
  /** after slippage and fees on both sides */
  net: number;
  /** net minus the benchmark over the same sessions */
  excess: number;
}

export interface Replay {
  trades: Trade[];
  /** account value over its start, after each session */
  curve: { tMs: number; value: number }[];
  /** entries that were not taken, by reason */
  passed: Record<string, number>;
}

const reasonKey = (r: string) => r.replace(/[(:<>≥].*$/, '').replace(/-?\d[\d.,]*%?/g, '').replace(/\s+/g, ' ').trim();
const tally = (into: Record<string, number>, key: string) => void (into[key] = (into[key] ?? 0) + 1);

interface Held {
  idea: Idea;
  entry: { mode: 'sim'; side: 'BUY'; qty: 1; submittedMs: number; filledAvgPrice: number };
  entryMs?: number;
  stakeUsd: number;
  /** newest score of the same playbook on the same name */
  score: number;
  exit?: { submittedMs: number; why: Trade['why'] };
}

/**
 * The live order loop on past sessions: decide after the close, fill at the next
 * open, one position per name, the live size caps. `ideasAt` may only read bars
 * through the tape it is given.
 */
export function replayAccount(o: {
  benchmark: readonly DailyBar[];
  tape: Tape;
  ideasAt: (asOfMs: number) => Idea[];
  fromMs: number;
  /** nothing is entered after this, so every trade has the time to end */
  lastEntryMs: number;
  equityUsd: number;
  /** buy this many dollars of every entry instead of sizing it: measures the signal without the account */
  stakeUsd?: number;
}): Replay {
  const { benchmark, tape } = o;
  const benchOpen = new Map(benchmark.map(b => [b.tMs, b.open]));
  const benchClose = new Map(benchmark.map(b => [b.tMs, b.close]));
  const trades: Trade[] = [];
  const curve: Replay['curve'] = [];
  const passed: Record<string, number> = {};
  let held: Held[] = [];
  let realized = 0;
  for (const session of benchmark) {
    if (session.tMs < dayOf(o.fromMs)) continue;
    const now = session.tMs + DAY_MS;
    const since = (h: Held) => tape.between(h.idea.ticker, h.entry.submittedMs - GONE_MS, now);

    // ── fills
    const close = (h: Held, exitMs: number, price: number, feeUsd: number, bench: number | undefined, why: Trade['why']) => {
      const paid = h.entry.filledAvgPrice;
      const net = (price - feeUsd - paid - equityFee(1, paid)) / paid;
      const b0 = benchOpen.get(h.entryMs!);
      realized += h.stakeUsd * net;
      // without the benchmark's price there is no excess, and a guess would be worse
      trades.push({ ticker: h.idea.ticker, entryMs: h.entryMs!, exitMs, why, stakeUsd: h.stakeUsd, net, excess: b0 && bench ? net - (bench / b0 - 1) : NaN });
    };
    held = held.filter(h => {
      const bars = since(h);
      if (h.entryMs === undefined) {
        const f = simulateFill(h.entry, bars, now);
        if (f?.status === 'expired') {
          tally(passed, 'no session to buy in');
          return false;
        }
        if (f) {
          h.entryMs = f.tMs;
          h.entry.filledAvgPrice = f.price;
        }
        return true;
      }
      if (h.exit) {
        const f = simulateFill({ mode: 'sim', side: 'SELL', qty: 1, submittedMs: h.exit.submittedMs }, bars, now);
        if (f?.status === 'filled') {
          close(h, f.tMs, f.price, f.feeUsd, benchOpen.get(f.tMs), h.exit.why);
          return false;
        }
      }
      const last = bars[bars.length - 1];
      if (now - last.tMs <= GONE_MS) return true;
      const price = last.close * (1 - EQUITY_EXECUTION_DEFAULTS.slippageBps / 10_000);
      close(h, last.tMs, price, equityFee(1, price), benchClose.get(last.tMs), 'delisted');
      return false;
    });

    // ── signals, exits, entries: the order of the live pass
    const ideas = o.ideasAt(now);
    for (const h of held) {
      h.score = ideas.find(i => i.ticker === h.idea.ticker)?.score ?? h.score;
      if (h.entryMs === undefined || h.exit) continue;
      const x = evaluateEquityExit({ entry: h.entry, horizonDays: h.idea.horizonDays, stopPrice: h.idea.stopPrice, reversed: h.score < 0 }, since(h), now);
      if (x.reason) h.exit = { submittedMs: now, why: x.reason as Trade['why'] };
    }
    if (now <= o.lastEntryMs) {
      for (const idea of ideas) {
        if (!idea.enter) continue;
        if (held.some(h => h.idea.ticker === idea.ticker)) {
          tally(passed, 'already held');
          continue;
        }
        const entry: Held['entry'] = { mode: 'sim', side: 'BUY', qty: 1, submittedMs: now, filledAvgPrice: 0 };
        if (o.stakeUsd) {
          held.push({ idea, entry, stakeUsd: o.stakeUsd, score: idea.score });
          continue;
        }
        const bars = tape.live(idea.ticker, now);
        const last = bars[bars.length - 1];
        const s = sizeEquityPosition({
          equity: o.equityUsd,
          // whole shares are bought at the price on the screen that day, not at one adjusted since
          price: last ? last.close / tape.factor(idea.ticker, last) : NaN,
          dailyVol: dailyVolatility(bars, now) ?? NaN,
          avgDailyDollarVolume: avgDailyDollarVolume(bars, now) ?? NaN,
          grossExposure: held.reduce((sum, h) => sum + h.stakeUsd, 0),
        });
        if (s.shares === 0) {
          tally(passed, reasonKey(s.reasons[0]));
          continue;
        }
        held.push({ idea, entry, stakeUsd: s.notional, score: idea.score });
      }
    }
    const open = held.reduce((sum, h) => {
      const last = h.entryMs === undefined ? undefined : since(h).at(-1);
      return sum + (last ? h.stakeUsd * (last.close / h.entry.filledAvgPrice - 1) : 0);
    }, 0);
    curve.push({ tMs: session.tMs, value: 1 + (realized + open) / o.equityUsd });
  }
  if (held.length) tally(passed, 'still open when the data ends');
  return { trades, curve, passed };
}

// ───────────────────────── measurement ─────────────────────────

export type Verdict = 'edge' | 'no edge shown' | 'loses' | 'too little data';

export interface Measured {
  trades: number;
  tickers: number;
  months: number;
  years: number;
  /** mean excess return per trade over the benchmark, net of costs; the interval resamples whole entry months */
  excess: Interval;
  /** mean return per trade, net of costs */
  net: Interval;
  /** false = too few months: the intervals above are not to be used */
  intervals: boolean;
  /** trades that beat the benchmark */
  hitRate: number;
  /** trades that made money */
  winRate: number;
  /** dollars bought and sold per year ÷ account */
  turnover: number;
  /** deepest fall of the account from an earlier peak, as a fraction of it */
  maxDrawdown: number;
  pnlUsd: number;
  pnl: Interval;
  delisted: number;
  /** mean excess if every delisted holding had gone to zero instead of its last price */
  excessIfDelistedLost: number;
  exits: Record<string, number>;
  byYear: Record<string, { trades: number; excess: number }>;
  verdict: Verdict;
}

const month = (t: Trade) => ymd(t.entryMs).slice(0, 7);
const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

export function measureTrades(r: Replay, equityUsd: number): Measured {
  const trades = r.trades.filter(t => Number.isFinite(t.excess));
  const interval = (f: (t: Trade) => number) => clusterBootstrap(trades.map(t => ({ cluster: month(t), value: f(t) })));
  const excess = interval(t => t.excess);
  const years = r.curve.length > 1 ? (r.curve[r.curve.length - 1].tMs - r.curve[0].tMs) / (365.25 * DAY_MS) : 0;
  let peak = 1;
  let maxDrawdown = 0;
  for (const c of r.curve) {
    peak = Math.max(peak, c.value);
    maxDrawdown = Math.max(maxDrawdown, 1 - c.value / peak);
  }
  const exits: Record<string, number> = {};
  const byYear: Measured['byYear'] = {};
  for (const t of trades) {
    tally(exits, t.why);
    byYear[ymd(t.entryMs).slice(0, 4)] = { trades: 0, excess: 0 };
  }
  for (const y of Object.keys(byYear)) {
    const xs = trades.filter(t => ymd(t.entryMs).startsWith(y)).map(t => t.excess);
    byYear[y] = { trades: xs.length, excess: avg(xs) };
  }
  const intervals = excess.clusters >= MIN_MONTHS;
  return {
    trades: trades.length,
    tickers: new Set(trades.map(t => t.ticker)).size,
    months: excess.clusters,
    years,
    excess,
    net: interval(t => t.net),
    intervals,
    hitRate: avg(trades.map(t => Number(t.excess > 0))),
    winRate: avg(trades.map(t => Number(t.net > 0))),
    turnover: years > 0 ? trades.reduce((s, t) => s + t.stakeUsd * (2 + t.net), 0) / equityUsd / years : 0,
    maxDrawdown,
    pnlUsd: trades.reduce((s, t) => s + t.stakeUsd * t.net, 0),
    pnl: interval(t => t.stakeUsd * t.net),
    delisted: exits.delisted ?? 0,
    excessIfDelistedLost: avg(trades.map(t => (t.why === 'delisted' ? t.excess - t.net - 1 : t.excess))),
    exits,
    byYear,
    verdict: !intervals ? 'too little data' : excess.low > 0 ? 'edge' : excess.high < 0 ? 'loses' : 'no edge shown',
  };
}

// ───────────────────────── supply chain ─────────────────────────

const SUBMISSIONS = /data\.sec\.gov\/submissions\/CIK\d{10}\.json$/;
const answer = (text: string): HttpResponse => ({ ok: true, status: 200, text: async () => text });

/** One download per URL and run. Failures are not kept, so a retry really asks again. */
function remember(fetchFn: FetchLike): { fetch: FetchLike; forget(part: string): void } {
  const seen = new Map<string, Promise<string>>();
  return {
    async fetch(url, init) {
      const hit = seen.get(url);
      if (hit) return answer(await hit);
      const res = await fetchFn(url, init);
      const text = await res.text();
      if (res.ok) seen.set(url, Promise.resolve(text));
      return { ok: res.ok, status: res.status, text: async () => text };
    },
    forget(part) {
      for (const k of seen.keys()) if (k.includes(part)) seen.delete(k);
    },
  };
}

/** The SEC's list holds a filer's latest ~1,000 filings; older ones sit in files it names. This joins them. */
export function fullHistoryFetch(fetchFn: FetchLike, sinceMs: number, delayMs = 150): FetchLike {
  return async (url, init) => {
    const res = await fetchFn(url, init);
    if (!SUBMISSIONS.test(url) || !res.ok) return res;
    const json = JSON.parse(await res.text());
    const recent = (json.filings?.recent ?? {}) as Record<string, unknown[]>;
    for (const f of (json.filings?.files ?? []) as { name?: string; filingTo?: string }[]) {
      if (!f.name || !(Date.parse(String(f.filingTo)) >= sinceMs)) continue;
      await sleep(delayMs);
      const more = await fetchFn(`https://data.sec.gov/submissions/${f.name}`, init);
      // half a history would silently look like a whole one
      if (!more.ok) return more;
      const rows = JSON.parse(await more.text()) as Record<string, unknown[]>;
      for (const k of Object.keys(recent)) recent[k] = [...recent[k], ...(rows[k] ?? [])];
    }
    return answer(JSON.stringify(json));
  };
}

/** The SEC as it stood at `asOfMs`: filings that were not public yet are absent from the filer's list. */
export function asOfFetch(fetchFn: FetchLike, asOfMs: number): FetchLike {
  return async (url, init) => {
    const res = await fetchFn(url, init);
    if (!SUBMISSIONS.test(url) || !res.ok) return res;
    const json = JSON.parse(await res.text());
    const recent = json.filings?.recent as Record<string, unknown[]> | undefined;
    if (!recent) return answer(JSON.stringify(json));
    // same rule as the reader's own dating: public the day after the filing date
    const keep = (recent.filingDate ?? []).map(d => Date.parse(`${String(d)}T00:00:00Z`) + DAY_MS <= asOfMs);
    for (const k of Object.keys(recent)) recent[k] = recent[k].filter((_, i) => keep[i]);
    return answer(JSON.stringify(json));
  };
}

export interface LinkHistory {
  links: SupplyLink[];
  filings: number;
  failed: number;
  /** names no ticker was found for */
  unresolved: string[];
  /** suppliers without a single usable link */
  silent: string[];
}

/** Every link the live reader would have stored, by running it once on the day each filing became public. */
export async function linkHistory(suppliers: readonly string[], fromMs: number, toMs: number, opts: EdgarOptions): Promise<LinkHistory> {
  const sinceMs = fromMs - CUSTOMER_MOMENTUM_DEFAULTS.maxLinkAgeMs;
  const history = remember(fullHistoryFetch(opts.fetch ?? defaultFetch, sinceMs, opts.delayMs));
  const at = (asOfMs: number): EdgarOptions => ({ ...opts, fetch: asOfFetch(history.fetch, asOfMs) });
  const index: TickerIndex = await loadTickerIndex(at(toMs));
  const out: LinkHistory = { links: [], filings: 0, failed: 0, unresolved: [], silent: [] };
  for (const supplier of new Set(suppliers.map(s => s.toUpperCase()))) {
    const byKey = new Map<string, SupplyLink>();
    const entry = index.byTicker.get(supplier);
    if (!entry) {
      out.silent.push(supplier);
      continue;
    }
    const url = `https://data.sec.gov/submissions/CIK${String(entry.cik).padStart(10, '0')}.json`;
    const headers = { 'User-Agent': opts.userAgent, Accept: 'application/json' };
    const { text } = await retry(() => fetchText(at(toMs).fetch!, url, { headers, timeoutMs: 60_000 }), { label: 'edgar' });
    const days = new Set(parseSubmissions(JSON.parse(text)).map(f => f.asOfMs).filter(t => t >= sinceMs && t <= toMs));
    for (const day of [...days].sort((a, b) => a - b)) {
      out.filings++;
      try {
        const ex = await fetchCustomerLinks(supplier, { ...at(day), index });
        // the reader falls back to the annual report when a 10-Q cannot be read
        if (ex && ex.filing.asOfMs !== day && ex.quarterly?.filing.asOfMs !== day) out.failed++;
        for (const l of ex?.links ?? []) byKey.set(`${l.customer}|${l.source}`, { supplier, customer: l.customer, revenueShare: l.revenueShare, asOfMs: l.asOfMs, source: l.source });
        for (const m of [...(ex?.unresolved ?? []), ...(ex?.quarterly?.unresolved ?? [])]) if (m.name && !out.unresolved.includes(m.name)) out.unresolved.push(m.name);
      } catch (err) {
        out.failed++;
        log.warn('filing not read', { supplier, day: ymd(day), err: String(err).slice(0, 160) });
      }
    }
    if (byKey.size === 0) out.silent.push(supplier);
    out.links.push(...byKey.values());
    // filings run to megabytes each and no other supplier needs them
    history.forget('/Archives/edgar/data/');
  }
  return out;
}

/** The live supply scan: links public by then, trailing returns by then. */
export function supplyIdeas(links: readonly SupplyLink[], tape: Tape, horizonDays: number, blocked: Record<string, number> = {}): (asOfMs: number) => Idea[] {
  return now => {
    const known = links.filter(l => l.asOfMs <= now);
    if (known.length === 0) return [];
    const returns: Record<string, number | undefined> = {};
    for (const t of new Set(known.flatMap(l => [l.supplier, l.customer]))) returns[t] = trailingReturn(tape.live(t, now), now);
    return selectCustomerMomentum(customerMomentum(known, returns, now), now).map(c => {
      for (const r of c.reasons) tally(blocked, reasonKey(r));
      return { ref: `supply:${c.supplier}:${ymd(now)}`, ticker: c.supplier, enter: c.reasons.length === 0, horizonDays, score: c.gap ?? 0 };
    });
  };
}

// ───────────────────────── IPOs ─────────────────────────

/** The live IPO scan: listings of this month and of the month 35 days ago, one verdict each. */
export function ipoIdeas(ipos: readonly IpoRecord[], tape: Tape, horizonDays: number, verdicts: Record<string, number> = {}): (asOfMs: number) => Idea[] {
  const byMonth = new Map<string, IpoRecord[]>();
  for (const i of ipos) {
    const m = ymd(i.listDateMs).slice(0, 7);
    byMonth.set(m, [...(byMonth.get(m) ?? []), i]);
  }
  const done = new Set<IpoRecord>();
  return now => {
    const out: Idea[] = [];
    for (const m of new Set([now - 35 * DAY_MS, now].map(t => ymd(t).slice(0, 7)))) {
      for (const ipo of byMonth.get(m) ?? []) {
        if (done.has(ipo) || ipo.listDateMs > now) continue;
        const bars = tape.live(ipo.ticker, now);
        const first = bars.find(b => b.tMs >= dayOf(ipo.listDateMs));
        if (!first) continue;
        // the offer price predates every split since; compare it in the units of the bars
        const d = evaluateIpo({ ...ipo, offerPrice: ipo.offerPrice * tape.factor(ipo.ticker, first) }, bars, now);
        if (d.action !== 'enter' && d.action !== 'skip') continue;
        done.add(ipo);
        for (const r of d.action === 'enter' ? ['breakout'] : d.reasons) tally(verdicts, reasonKey(r));
        out.push({
          ref: `ipo:${ipo.ticker}:${ymd(ipo.listDateMs)}`,
          ticker: ipo.ticker,
          enter: d.action === 'enter',
          horizonDays: Math.max(1, Math.min(horizonDays, Math.floor((((d.timeExitMs ?? Infinity) - now) / DAY_MS) * (5 / 7)))),
          score: 0,
          stopPrice: d.stopPrice,
        });
      }
    }
    return out;
  };
}

/** Every priced listing between two dates. Throws when a month is missing: a gap would read as a quiet month. */
export async function ipoHistory(fromMs: number, toMs: number, opts: { fetch?: FetchLike; userAgent: string; paceMs?: number }): Promise<IpoRecord[]> {
  const out = new Map<string, IpoRecord>();
  const d = new Date(fromMs);
  for (let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); t <= toMs; ) {
    const m = ymd(t).slice(0, 7);
    const cal = await retry(() => fetchIpoCalendar(m, opts), { label: 'ipo-calendar' });
    for (const l of cal.priced) {
      const ipo = toIpoRecord(l);
      if (ipo && ipo.listDateMs >= dayOf(fromMs) && ipo.listDateMs <= toMs) out.set(`${ipo.ticker}|${ipo.listDateMs}`, ipo);
    }
    const next = new Date(t);
    t = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1);
    await sleep(opts.paceMs ?? 1_000);
  }
  return [...out.values()].sort((a, b) => a.listDateMs - b.listDateMs || a.ticker.localeCompare(b.ticker));
}

// ───────────────────────── runs ─────────────────────────

const COMMON_LIMITS = [
  'the replay decides once after each close and always gets the next open; the live scan runs every six hours',
  'fills pay 5 bp of slippage and 1 bp of fees a side whatever the size of the company; small caps cost more',
  'volume is the consolidated tape, the live scan sees IEX volume only and therefore sizes smaller',
];
const LIMITS: Record<EquityBacktest, string[]> = {
  'equity-supply': [
    'the suppliers were chosen today, knowing which companies did well: this flatters the result',
    'names are matched against the SEC ticker file of today, so customers since delisted or acquired are missing',
    'positions opened in neighbouring months overlap, so the interval is somewhat too narrow',
    ...COMMON_LIMITS,
  ],
  'equity-ipo': [
    'the calendar is the one served today; a listing it dropped or renamed is missing',
    'lock-up expiry is assumed at 180 days for every listing, as in the live rule',
    ...COMMON_LIMITS,
  ],
};

export interface EquityDetail {
  measured: Measured;
  /** IPOs: every breakout at an equal stake, which the account cannot do */
  screenAlone?: Measured;
  /** what was asked for and what arrived */
  coverage: Record<string, unknown>;
  /** why names were not bought */
  passed: Record<string, number>;
  /** [ticker, bought, sold, why, stake $, net, excess] */
  trades: (string | number)[][];
  notReconstructed: string[];
}

export interface EquityBacktestOptions {
  fromMs: number;
  toMs: number;
  suppliers?: string[];
}

export interface EquityBacktestDeps {
  history?: HistoryLoader;
  fetch?: FetchLike;
  /** pauses between requests; 0 in tests */
  paceMs?: number;
}

/** What a person has to provide before the replay can say anything. Empty = it can run. */
export function missingInputs(kind: EquityBacktest, suppliers: readonly string[] = config.equities.suppliers): string[] {
  const out: string[] = [];
  if (!PRICE_SOURCES.some(s => s.enabled())) {
    out.push('daily prices: set ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (a free account at alpaca.markets is enough)');
  }
  if (kind === 'equity-supply') {
    if (!config.equities.secUserAgent) out.push('filings: set MIDAS_SEC_USER_AGENT to a name and a contact address; the SEC refuses anonymous readers');
    if (suppliers.length === 0) out.push('suppliers: set MIDAS_EQUITY_SUPPLIERS or pass --suppliers FN,SWKS,…');
  }
  return out;
}

const round = (x: number, d = 5) => Math.round(x * 10 ** d) / 10 ** d;
/** a stored run may not exceed 500,000 characters */
const MAX_STORED_TRADES = 4_000;

export async function runEquityBacktest(kind: EquityBacktest, o: EquityBacktestOptions, deps: EquityBacktestDeps = {}): Promise<{ run: BacktestRun; detail: EquityDetail }> {
  const e = config.equities;
  const { fromMs, toMs } = o;
  const load = deps.history ?? historyLoader({ fetch: deps.fetch });
  const horizonDays = e.horizonDays;
  // the longest a position can last: its calendar limit plus the wait for a session to sell in
  const lastEntryMs = toMs - (Math.ceil((horizonDays * 7) / 5) + 2 * EQUITY_EXECUTION_DEFAULTS.maxEntryWaitDays) * DAY_MS;
  const bench = await load(e.benchmark, fromMs, toMs);
  if (!bench) throw new Error(`no history for the benchmark ${e.benchmark}`);
  const names = new Map<string, TickerHistory>();
  const sources: Record<string, number> = {};
  const add = (key: string, h: TickerHistory) => {
    names.set(key, h);
    tally(sources, h.source);
  };
  const passed: Record<string, number> = {};
  const tape = new Tape(names);
  let ideasAt: (asOfMs: number) => Idea[];
  let coverage: Record<string, unknown>;
  let universe: number;
  let screen: ((asOfMs: number) => Idea[]) | undefined;

  if (kind === 'equity-supply') {
    const suppliers = o.suppliers?.length ? o.suppliers : e.suppliers;
    const h = await linkHistory(suppliers, fromMs, toMs, { userAgent: e.secUserAgent, fetch: deps.fetch, delayMs: deps.paceMs });
    const tickers = [...new Set(h.links.flatMap(l => [l.supplier, l.customer]))].sort();
    const withoutPrices: string[] = [];
    for (const t of tickers) {
      const b = await load(t, fromMs - LOOKBACK_MS, toMs);
      if (b) add(t, b);
      else withoutPrices.push(t);
    }
    ideasAt = supplyIdeas(h.links, tape, horizonDays, passed);
    universe = tickers.length;
    coverage = { suppliers, filings: h.filings, filingsFailed: h.failed, links: h.links.length, pairs: new Set(h.links.map(l => `${l.supplier}|${l.customer}`)).size, silent: h.silent, unresolved: h.unresolved.slice(0, 100), withoutPrices };
  } else {
    // the endpoint only answers clients that look like a browser; same header as the live scan, no contact detail
    const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
    const listed = await ipoHistory(fromMs, lastEntryMs, { fetch: deps.fetch, userAgent, paceMs: deps.paceMs });
    const ipos: IpoRecord[] = [];
    let withoutPrices = 0;
    let startsLate = 0;
    let offerUnchecked = 0;
    for (const ipo of listed) {
      // a symbol can be reused, so prices are kept per listing
      const b = await load(ipo.ticker, ipo.listDateMs, Math.min(toMs, ipo.listDateMs + 200 * DAY_MS), ipo.listDateMs + 5 * DAY_MS);
      if (!b) {
        withoutPrices++;
        continue;
      }
      // the base must be the first sessions; prices that begin later would invent one
      if (b.bars[0].tMs - dayOf(ipo.listDateMs) > STALE_MS) {
        startsLate++;
        continue;
      }
      if (!b.printed.has(b.bars[0].tMs)) offerUnchecked++;
      const key = `${ipo.ticker}@${ymd(ipo.listDateMs)}`;
      add(key, b);
      ipos.push({ ...ipo, ticker: key });
    }
    ideasAt = ipoIdeas(ipos, tape, horizonDays, passed);
    // The live sizer needs 20 daily returns, so a breakout before the 21st session is
    // never bought and its one verdict is spent. Measured apart, or a rule that hardly
    // trades would hide what its screen is worth.
    screen = ipoIdeas(ipos, tape, horizonDays);
    universe = ipos.length;
    coverage = { listed: listed.length, replayed: ipos.length, withoutPrices, startsLate, offerUnchecked };
  }

  const account = { benchmark: bench.bars, tape, fromMs, lastEntryMs, equityUsd: e.equityUsd };
  const replay = replayAccount({ ...account, ideasAt });
  for (const [k, n] of Object.entries(replay.passed)) passed[k] = (passed[k] ?? 0) + n;
  const m = measureTrades(replay, e.equityUsd);
  const detail: EquityDetail = {
    measured: m,
    screenAlone: screen && measureTrades(replayAccount({ ...account, ideasAt: screen, stakeUsd: e.equityUsd * EQUITY_SIZING_DEFAULTS.maxNameFrac }), e.equityUsd),
    coverage: { ...coverage, sources, benchmark: e.benchmark, benchmarkSource: bench.source, firstSession: ymd(bench.bars[0].tMs), lastSession: ymd(bench.bars[bench.bars.length - 1].tMs), withoutExcess: replay.trades.length - m.trades },
    passed,
    trades: replay.trades.slice(0, MAX_STORED_TRADES).map(t => [t.ticker, ymd(t.entryMs), ymd(t.exitMs), t.why, round(t.stakeUsd, 2), round(t.net), Number.isFinite(t.excess) ? round(t.excess) : '']),
    notReconstructed: LIMITS[kind],
  };
  return {
    run: {
      strategy: kind,
      params: { from: ymd(fromMs), to: ymd(toMs), equityUsd: e.equityUsd, horizonDays, execution: EQUITY_EXECUTION_DEFAULTS, sizing: EQUITY_SIZING_DEFAULTS, rule: kind === 'equity-supply' ? CUSTOMER_MOMENTUM_DEFAULTS : IPO_DEFAULTS },
      fromMs,
      toMs,
      trades: m.trades,
      markets: universe,
      events: m.months,
      pnlUsd: m.pnlUsd,
      pnlLowUsd: m.intervals ? m.pnl.low * m.trades : undefined,
      pnlHighUsd: m.intervals ? m.pnl.high * m.trades : undefined,
      // money made in a rising market is not the claim; beating the benchmark is
      claim: { effect: m.excess.mean, low: m.intervals ? m.excess.low : undefined, high: m.intervals ? m.excess.high : undefined },
      detail,
    },
    detail,
  };
}

const pct = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(2)}%`;

const CONCLUSION: Record<Verdict, string> = {
  edge: 'The interval lies above zero: the rule beat the benchmark on this history. It stays shadow-only until the live record agrees.',
  'no edge shown': 'NO EDGE SHOWN: the interval includes zero. The rule stays shadow-only.',
  loses: 'THE RULE LOSES: the whole interval lies below zero. The rule stays shadow-only.',
  'too little data': `TOO LITTLE DATA: fewer than ${MIN_MONTHS} months with a trade, so no interval is given and nothing is shown. The rule stays shadow-only.`,
};

export function equityTable(kind: EquityBacktest, d: EquityDetail): string {
  const m = d.measured;
  const iv = (i: Interval, m = d.measured) => `${pct(i.mean)}${m.intervals ? ` [${pct(i.low)}, ${pct(i.high)}]` : ' (no interval)'}`;
  const list = (r: Record<string, number>) => Object.entries(r).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
  const show = (v: unknown) => (Array.isArray(v) ? v.join(' ') || 'none' : v && typeof v === 'object' ? list(v as Record<string, number>) : String(v));
  return [
    `${kind.toUpperCase()} — ${m.trades} trades in ${m.tickers} names, ${m.months} entry months, ${m.years.toFixed(1)} years of sessions`,
    ...(m.years < WANTED_YEARS - 0.1 ? [`  SHORT HISTORY: under the ${WANTED_YEARS} years this measurement is meant to cover`] : []),
    `  excess over ${show(d.coverage.benchmark)} per trade, net   ${iv(m.excess)}`,
    `  return per trade, net             ${iv(m.net)}`,
    `  beat the benchmark ${(100 * m.hitRate).toFixed(1)}%, made money ${(100 * m.winRate).toFixed(1)}%`,
    `  account: ${m.pnlUsd >= 0 ? '+' : '−'}$${Math.abs(m.pnlUsd).toFixed(2)}, turnover ${m.turnover.toFixed(1)}× a year, worst drawdown ${(100 * m.maxDrawdown).toFixed(1)}%`,
    `  exits: ${list(m.exits)}`,
    ...(m.delisted ? [`  if the ${m.delisted} delisted holdings had gone to zero: ${pct(m.excessIfDelistedLost)} per trade`] : []),
    ...Object.entries(m.byYear).map(([y, r]) => `  ${y}  ${String(r.trades).padStart(4)} trades  ${pct(r.excess)}`),
    '  intervals are 95%, resampled by entry month',
    ...(d.screenAlone
      ? [
          `The screen alone, every breakout at an equal stake (the engine does NOT trade this: it cannot size a listing before its 21st session):`,
          `  ${d.screenAlone.trades} trades in ${d.screenAlone.months} months, excess per trade ${iv(d.screenAlone.excess, d.screenAlone)}, beat the benchmark ${(100 * d.screenAlone.hitRate).toFixed(1)}%: ${d.screenAlone.verdict}`,
        ]
      : []),
    'Coverage:',
    ...Object.entries(d.coverage).map(([k, v]) => `  ${k}: ${show(v)}`),
    `Not bought (${kind === 'equity-supply' ? 'supplier-days' : 'listings'} per reason): ${list(d.passed)}`,
    CONCLUSION[m.verdict],
    'Not reconstructed:',
    ...d.notReconstructed.map(x => `  - ${x}`),
  ].join('\n');
}

export { Tape };
