// Every hour: what do listed options say about the open "Bitcoin / Ethereum
// above $X on <date>" markets, and does the market move towards it?
//
// For each market whose price is still open (5–95¢, tight quote) three bands
// for the price four hours ahead go into `path_band`: around the options'
// probability, around the market's own price, and the random walk's. They are
// scored there like every other band. Nobody else follows these markets, so
// the price that settles a band is read from the venue's own history here.
//
// Bands are deleted after two weeks and the question takes three, so each event
// (asset and expiry) keeps its sums in one `fitted_param` row, recomputed from
// its bands while they exist (core/optionsedge.ts). Nothing is traded.
//
// Two differences are part of the measured gap and not corrected: the markets
// settle on Binance BTC/USDT at noon New York time, Deribit's options on its
// own USD index at 08:00 UTC, between whose expiries variance is interpolated.
import { digitalBand, impliedAbove, optionsReport, randomWalkForecast, summarizeOptionsEvent, thresholdQuestion, type OptionSlice, type OptionsEventSummary, type OptionsLabels, type PriceQuantiles } from '@midas/core';
import type { FittedParam, FittedParamInput, PathBand, PathBandInput, StrategyTrialInput } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import type { Handler } from '../ledger/types';
import type { Conn } from '../stdb';
import { fetchJson, limiter, retry, safeJson } from '../util/async';
import { input } from '../util/inputs';
import { fetchSmiles } from '../venues/deribit';
import { fromGamma, polymarket } from '../venues/polymarket';
import { bestPrices } from '../venues/polymarket-batch';
import type { VenueMarket } from '../venues';
import { NAIVE, realizedAt } from './forecast';

const log = logger('options-implied');

const MIN = 60_000;
/** The published half-life of the gap is about four hours (arXiv 2606.19517). */
export const HORIZON_MIN = 240;
/** a market must outlive the horizon by this much: at the end its price is the outcome */
const SPARE_MIN = 30;
/** all bands of an event must still be stored when it expires */
const MAX_DAYS = 8;
const MAX_SPREAD = 0.05;
/** the venue keeps one-minute prices for a week */
const SCORE_WITHIN_MIN = 6 * 1440;

export const OPTIONS = 'options-implied';
export const LABELS: OptionsLabels = { options: OPTIONS, market: 'market-implied', walk: NAIVE };
/** the trial id carries the rule's version: a changed rule is a new trial */
const TRIAL_ID = `${OPTIONS}:v1`;

export interface ThresholdMarket {
  market: VenueMarket;
  asset: 'BTC' | 'ETH';
  strike: number;
  above: boolean;
  expiryMs: number;
}

export function thresholdMarkets(events: Record<string, any>[], nowMs: number): ThresholdMarket[] {
  const out = new Map<string, ThresholdMarket>();
  for (const ev of events) {
    for (const raw of (ev.markets ?? []) as Record<string, any>[]) {
      const market = fromGamma(raw, ev);
      const q = market?.active ? thresholdQuestion(market.question) : undefined;
      if (!market || !q) continue;
      const expiryMs = Date.parse(market.endDate);
      if (!(expiryMs >= nowMs + (HORIZON_MIN + SPARE_MIN) * MIN) || expiryMs > nowMs + MAX_DAYS * 1440 * MIN) continue;
      out.set(market.conditionId, { market, ...q, expiryMs });
    }
  }
  return [...out.values()];
}

async function openThresholdMarkets(nowMs: number): Promise<ThresholdMarket[]> {
  const events: Record<string, any>[] = [];
  for (const tag of ['bitcoin', 'ethereum']) {
    const page = await retry(() => fetchJson<{ events?: Record<string, any>[] }>(`${config.polymarket.gammaUrl}/events/keyset?closed=false&active=true&limit=100&tag_slug=${tag}&end_date_min=${iso(nowMs)}&end_date_max=${iso(nowMs + MAX_DAYS * 1440 * MIN)}&exclude_tag_id=102127`, { timeoutMs: 45_000 }), { label: 'gamma.events' });
    events.push(...(page.events ?? []));
  }
  return thresholdMarkets(events, nowMs);
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

export interface Comparison extends ThresholdMarket {
  mid: number;
  implied: number;
}

/** The markets both sides have an opinion on. */
export function compare(markets: ThresholdMarket[], quotes: ReadonlyMap<string, { bid?: number; ask?: number }>, smiles: Record<'BTC' | 'ETH', OptionSlice[]>, nowMs: number): Comparison[] {
  const out: Comparison[] = [];
  for (const m of markets) {
    const q = quotes.get(m.market.yesTokenId);
    if (q?.bid === undefined || q.ask === undefined || q.ask - q.bid > MAX_SPREAD + 1e-9) continue;
    const mid = (q.bid + q.ask) / 2;
    if (mid < 0.05 || mid > 0.95) continue;
    const above = impliedAbove(smiles[m.asset], m.strike, m.expiryMs, nowMs);
    if (above !== undefined) out.push({ ...m, mid, implied: m.above ? above : 1 - above });
  }
  return out;
}

const eventKey = (asset: string, expiryMs: number) => `${OPTIONS}:${asset}:${expiryMs}`;

interface EventDetail {
  asset: string;
  expiryMs: number;
  /** condition id → YES token, to look its price up once it is no longer listed */
  markets: Record<string, string>;
}

const eventRows = (conn: Conn): FittedParam[] => [...conn.db.fittedParam.kind.filter(OPTIONS)];
const detailOf = (row: FittedParam) => safeJson<EventDetail>(row.detail, { asset: '', expiryMs: 0, markets: {} });

export function optionsSummaries(rows: Iterable<{ value: string }>): OptionsEventSummary[] {
  return [...rows].map(r => safeJson<OptionsEventSummary | null>(r.value, null)).filter((s): s is OptionsEventSummary => s !== null && s.n > 0);
}

/** Our bands by market. One pass: an index lookup in the client cache is a full scan each time. */
function bandsByMarket(conn: Conn): Map<string, PathBand[]> {
  const out = new Map<string, PathBand[]>();
  for (const b of conn.db.pathBand.iter()) if (b.horizonMin === HORIZON_MIN) out.set(b.conditionId, [...(out.get(b.conditionId) ?? []), b]);
  return out;
}

/** Scores our bands whose four hours are over, and brings the sums of their events up to date. */
async function settle(ctx: Pick<EngineCtx, 'conn'>, nowMs: number): Promise<number> {
  const nowMin = nowMs / MIN;
  const rows = eventRows(ctx.conn);
  const tokens = new Map(rows.flatMap(r => Object.entries(detailOf(r).markets)));
  // a few minutes' grace: the venue's history lags
  const isDue = (b: PathBand) => b.realized === undefined && b.madeAtMin + HORIZON_MIN + 3 <= nowMin && b.madeAtMin + HORIZON_MIN >= nowMin - SCORE_WITHIN_MIN;
  const gate = limiter(4);
  const scores: { key: string; realized: number }[] = [];
  await Promise.all(
    [...bandsByMarket(ctx.conn)].map(([id, bands]) =>
      gate(async () => {
        const token = tokens.get(id);
        const due = bands.filter(isDue);
        if (!token || due.length === 0) return;
        const from = Math.min(...due.map(b => b.madeAtMin + HORIZON_MIN));
        try {
          const points = await polymarket.priceHistory!({ yesTokenId: token } as VenueMarket, { minutes: Math.ceil(nowMin - from) + 15, fidelityMin: 1 });
          // a point is the price AT its stamp; realizedAt expects the minute a bar opened
          const bars = points.map(p => ({ tsMs: p.tMs - MIN, close: p.p }));
          for (const b of due) {
            const realized = realizedAt(bars, (b.madeAtMin + HORIZON_MIN) * MIN);
            if (realized !== undefined) scores.push({ key: b.key, realized });
          }
        } catch (err) {
          log.warn('price history failed; the next run tries again', { market: id, err: String(err) });
        }
      })
    )
  );
  if (scores.length) await ctx.conn.reducers.scorePathBands({ scores });

  // a watched market is also scored by intel/forecast.ts, so look at every event, not only at what was scored here
  const after = bandsByMarket(ctx.conn);
  const updates: FittedParamInput[] = [];
  for (const row of rows) {
    const { asset, expiryMs, markets } = detailOf(row);
    const bands = Object.keys(markets).flatMap(id => after.get(id) ?? []).flatMap(b => (b.realized === undefined ? [] : [{ ...b, market: b.conditionId, realized: b.realized }]));
    const summary = summarizeOptionsEvent(asset, expiryMs, bands, LABELS);
    // bands already deleted must not shrink what they once proved
    if (summary && summary.n > row.n) updates.push(input<FittedParamInput>({ key: row.key, kind: OPTIONS, value: JSON.stringify(summary), n: summary.n, clusters: summary.markets, inUse: false, detail: row.detail }));
  }
  if (updates.length) await ctx.conn.reducers.upsertFittedParams({ rows: updates });
  return scores.length;
}

/** Remembers which markets belong to an event before anything is stored for them. */
async function register(ctx: Pick<EngineCtx, 'conn'>, rows: Comparison[]) {
  const byEvent = new Map<string, Comparison[]>();
  for (const r of rows) byEvent.set(eventKey(r.asset, r.expiryMs), [...(byEvent.get(eventKey(r.asset, r.expiryMs)) ?? []), r]);
  const changed: FittedParamInput[] = [];
  for (const [key, rs] of byEvent) {
    const old = ctx.conn.db.fittedParam.key.find(key);
    const known = old ? detailOf(old).markets : {};
    if (rs.every(r => known[r.market.conditionId])) continue;
    const markets = { ...known, ...Object.fromEntries(rs.map(r => [r.market.conditionId, r.market.yesTokenId])) };
    const detail: EventDetail = { asset: rs[0].asset, expiryMs: rs[0].expiryMs, markets };
    changed.push(input<FittedParamInput>({ key, kind: OPTIONS, value: old?.value ?? 'null', n: old?.n ?? 0, clusters: old?.clusters ?? 0, inUse: false, detail: JSON.stringify(detail) }));
  }
  if (changed.length) await ctx.conn.reducers.upsertFittedParams({ rows: changed });
}

export function bandsFor(c: Comparison, history: { tMs: number; p: number }[], madeAtMin: number): PathBandInput[] {
  const lifeMs = c.expiryMs - madeAtMin * MIN;
  const band = (model: string, q: PriceQuantiles | undefined): PathBandInput[] => (q ? [{ conditionId: c.market.conditionId, madeAtMin, horizonMin: HORIZON_MIN, model, ...q, priceAtMade: c.mid }] : []);
  const out = [...band(LABELS.options, digitalBand(c.implied, lifeMs, HORIZON_MIN * MIN)), ...band(LABELS.market, digitalBand(c.mid, lifeMs, HORIZON_MIN * MIN))];
  // the same walk as intel/forecast.ts: five-minute steps from recent prices, ending at the current one
  if (history.length >= 16) {
    const steps = HORIZON_MIN / 5;
    const rw = randomWalkForecast([...history.map(h => h.p), c.mid], steps);
    out.push(...band(LABELS.walk, { q10: rw.q10[steps - 1], q50: rw.point[steps - 1], q90: rw.q90[steps - 1] }));
  }
  return out;
}

/** What the venue and the options say right now. Also the live check that needs no database. */
export async function comparisons(nowMs = Date.now()): Promise<{ listed: number; compared: Comparison[] }> {
  const [markets, BTC, ETH] = [await openThresholdMarkets(nowMs), await fetchSmiles('BTC'), await fetchSmiles('ETH')];
  const quotes = await bestPrices(markets.map(m => m.market.yesTokenId));
  return { listed: markets.length, compared: compare(markets, quotes, { BTC, ETH }, Date.now()) };
}

/** Until the verdict is in the trial ledger. */
export function optionsImpliedDue(conn: Conn): boolean {
  return config.optionsImplied.enabled && !conn.db.strategyTrial.id.find(TRIAL_ID);
}

export const scanOptionsImplied: Handler = async ctx => {
  // first, so an unreachable options venue cannot hold up the record
  const scored = await settle(ctx, Date.now());
  const report = optionsReport(optionsSummaries(eventRows(ctx.conn)), Date.now());
  if (!report.verdict.startsWith('collecting')) {
    const passed = report.verdict.startsWith('passed');
    await ctx.conn.reducers.recordStrategyTrials({
      trials: [
        input<StrategyTrialInput>({
          id: TRIAL_ID,
          family: OPTIONS,
          variant: `${HORIZON_MIN} min ahead, pinball loss, market − options`,
          source: 'shadow',
          n: report.n,
          clusters: report.events,
          // the ledger reads "above zero = better", a loss the other way round
          effect: -report.versusMarket.value,
          low: -report.versusMarket.high,
          high: -report.versusMarket.low,
          // the only variant of its family, so both bars are the same one
          passedRaw: passed,
          passedDeflated: passed,
          detail: JSON.stringify(report),
        }),
      ],
    });
    return { result: { scored, verdict: report.verdict } };
  }

  const { listed, compared } = await comparisons();
  await register(ctx, compared);
  const madeAtMin = Math.floor(Date.now() / MIN);
  const gate = limiter(4);
  const bands = await Promise.all(
    compared.map(c =>
      gate(async () => {
        const history = await polymarket.priceHistory!(c.market, { minutes: 2 * 1440, fidelityMin: 5 }).catch(() => []);
        return bandsFor(c, history, madeAtMin);
      })
    )
  );
  if (bands.length) await ctx.conn.reducers.insertPathBands({ bands: bands.flat() });
  const gap = compared.length ? compared.reduce((s, c) => s + Math.abs(c.implied - c.mid), 0) / compared.length : 0;
  return { result: { scored, listed, compared: compared.length, bands: bands.flat().length, meanAbsGap: gap, verdict: report.verdict } };
};
