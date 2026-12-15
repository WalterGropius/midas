// The equities loop: read filings, record rule-based candidates, score them.
//
// Nothing here forecasts with a model. Supply-chain "customer momentum" buys
// a supplier whose disclosed customers have risen while it has not; the IPO
// playbook never buys on listing day and waits for a base. Whether either
// carries an edge today is exactly what the record is for: every candidate is
// written before the fact (`equity_signal`) and scored later against realized
// prices, net of costs and against a benchmark. Orders, when asked for, go to
// the broker's paper endpoint only — there is no live equities path.
import {
  avgDailyDollarVolume,
  customerMomentum,
  dailyVolatility,
  evaluateIpo,
  scoreShadow,
  selectCustomerMomentum,
  sizeEquityPosition,
  trailingReturn,
  DAY_MS,
  type DailyBar,
  type SupplyLink,
} from '@midas/core';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import type { Handler } from '../ledger/types';
import { msFromTs, tsFromMs, utcDay } from '../util/time';
import { AlpacaClient } from './alpaca';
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
  shares: number;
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
        shares: reasons.length === 0 ? (s?.shares ?? 0) : 0,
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
            horizonDays: e.horizonDays,
            score: d.refPrice && d.baseHigh ? d.refPrice / d.baseHigh - 1 : 0,
            sizeUsd: ok ? (s?.notional ?? 0) : 0,
            stopPrice: d.stopPrice ?? 0,
            reasons: [...d.reasons, ...(s && s.shares === 0 ? s.reasons : [])],
            shares: ok ? (s?.shares ?? 0) : 0,
          });
        }
      } catch (err) {
        log.warn('ipo calendar failed', { month, err: String(err).slice(0, 200) });
      }
    }
  }

  // ── optional paper orders; the client refuses any non-paper endpoint
  const orderIds = new Map<string, string>();
  if (e.paperOrders && e.alpacaKeyId && e.alpacaSecretKey) {
    const broker = new AlpacaClient({ keyId: e.alpacaKeyId, secretKey: e.alpacaSecretKey });
    for (const d of drafts.filter(x => x.direction === 1 && x.shares > 0)) {
      if ([...ctx.conn.db.equitySignal.iter()].some(s => s.ref === d.ref)) continue;
      try {
        const o = await broker.submitOrderOnce({ symbol: d.ticker, qty: d.shares, side: 'buy', type: 'market', clientOrderId: d.ref });
        orderIds.set(d.ref, o.id);
      } catch (err) {
        log.warn('paper order failed', { ticker: d.ticker, err: String(err).slice(0, 200) });
      }
    }
  }
  if (drafts.length) {
    await ctx.conn.reducers.insertEquitySignals({ signals: drafts.map(({ shares: _shares, ...d }) => ({ ...d, orderId: orderIds.get(d.ref) ?? '' })) });
  }
  return { result: { links: links.length, ipos, signals: drafts.length, actionable: drafts.filter(d => d.direction === 1).length, orders: orderIds.size } };
};

/** Score candidates whose horizon has passed, from realized prices only. */
export const equityScore: Handler = async ctx => {
  const now = Date.now();
  const due = [...ctx.conn.db.equitySignal.iter()].filter(s => s.direction !== 0 && s.scoredAt === undefined && now - msFromTs(s.createdAt) > s.horizonDays * DAY_MS);
  if (due.length === 0) return { result: { scored: 0 } };
  const from = Math.min(...due.map(s => msFromTs(s.createdAt))) - 10 * DAY_MS;
  const benchmark = await dailyBars(config.equities.benchmark, from);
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
