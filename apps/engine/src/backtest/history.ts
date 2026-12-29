// Resolved markets and their price history, straight from the venue.
//
// A run holds its sample in memory and keeps only the result (hard rule: no
// state outside SpacetimeDB); a caller may pass a throwaway tape cache so that
// an interrupted run need not ask the venue twice. Facts this relies on, all
// checked against the live services on 2026-12-21:
//   • Gamma refuses offsets past a few thousand; /markets/keyset pages on
//     `next_cursor` → `after_cursor`, 100 rows at a time.
//   • Data API v2 history: a point stamped t is the price AT t (the start of
//     its bucket), and it is the midpoint, not the last trade. `interval=max`
//     returns a market's whole life in one call; the 12-hour grain is
//     permanent, 1-minute history is kept for days and 5-minute for weeks. An
//     explicit start/end window may span at most 15 days.
//   • After a market closes one settlement point (0 or 1) is appended.
//   • Limits: 200 history requests and 300 listing requests per 10 s.
import { PriceTape, type ResolvedMarket, type TapePoint } from '@midas/core';
import { config } from '../config';
import { logger } from '../log';
import { fetchJson, limiter, retry, safeJson, sleep } from '../util/async';
import { fromGamma, parsePriceHistory } from '../venues/polymarket';
import type { VenueMarket } from '../venues/types';

const log = logger('backtest');
const DAY_MS = 86_400_000;

type Raw = Record<string, any>;

/** Everything the sample keeps of a Gamma row. */
export interface Resolved extends Omit<ResolvedMarket, 'tape'> {
  question: string;
  yesTokenId: string;
  startMs: number;
  volumeUsd: number;
  negRisk: boolean;
  /** outcomes are literally Yes and No */
  yesNo: boolean;
}

const TAG_CATEGORIES: [RegExp, string][] = [
  [/^(sports|nfl|nba|mlb|nhl|soccer|esports|tennis|golf|f1|formula 1|ufc|cricket)$/i, 'sports'],
  [/^(crypto|crypto prices|bitcoin|ethereum|token launch|airdrops)$/i, 'crypto'],
  [/^(geopolitics|middle east|ukraine|iran|israel|foreign policy)$/i, 'geopolitics'],
  [/^(weather|climate)$/i, 'weather'],
  [/^(mentions|mention markets)$/i, 'mentions'],
  [/^(economy|economic policy|fed|fed rates|inflation|economics)$/i, 'economics'],
  [/^(finance|business|stocks|earnings|ipos?|equities)$/i, 'finance'],
  [/^(politics|elections|global elections|world elections|us election)$/i, 'politics'],
  [/^(tech|ai|science|big tech|openai)$/i, 'tech'],
  [/^(culture|pop culture|movies|music|awards|entertainment|celebrities)$/i, 'culture'],
];

const parseMs = (v: unknown): number => {
  const s = String(v ?? '');
  // Gamma writes closedTime as "2026-10-06 02:19:40+00"
  return Date.parse(s.includes('T') ? s : s.replace(' ', 'T').replace(/\+00$/, 'Z'));
};

/**
 * One category name per market. Tags decide (ask Gamma for `include_tag=true`);
 * without them the fee schedule's name is the next best label. Whoever looks up
 * a measured edge must classify with this same function.
 */
export function marketCategory(raw: Raw): string {
  const tags = ((raw.tags ?? []) as { label?: string }[]).map(t => String(t.label ?? ''));
  for (const [re, name] of TAG_CATEGORIES) if (tags.some(t => re.test(t.trim()))) return name;
  const fee = /^(sports|crypto|politics|economics|finance|culture|tech|weather|mentions)/.exec(String(raw.feeType ?? ''));
  return fee ? fee[1] : 'other';
}

/** One game or match: over in hours, and never a carry candidate. */
function isGame(raw: Raw): boolean {
  return Boolean(raw.sportsMarketType || raw.gameStartTime || raw.gameId || raw.events?.[0]?.gameId);
}

export function toResolved(raw: Raw): Resolved | undefined {
  if (isGame(raw)) return undefined;
  const m = fromGamma(raw);
  if (!m || !m.closed || m.resolvedYes === undefined || !m.yesTokenId) return undefined;
  const closedMs = parseMs(raw.closedTime);
  return Number.isFinite(closedMs) ? toRow(raw, m, closedMs, m.resolvedYes) : undefined;
}

/**
 * A market the venue has not paid out yet, written as if YES had won today:
 * the worst case for whoever holds NO.
 */
export function toUnsettled(raw: Raw, nowMs: number): Resolved | undefined {
  if (isGame(raw)) return undefined;
  const m = fromGamma(raw);
  return m && m.resolvedYes === undefined && m.yesTokenId ? toRow(raw, m, nowMs, 1) : undefined;
}

function toRow(raw: Raw, m: VenueMarket, closedMs: number, payoutYes: number): Resolved | undefined {
  const startMs = parseMs(raw.startDate ?? raw.createdAt);
  const endMs = parseMs(m.endDate);
  if (![startMs, endMs].every(Number.isFinite)) return undefined;
  const category = marketCategory(raw);
  const outcomes: string[] = Array.isArray(raw.outcomes) ? raw.outcomes : safeJson(raw.outcomes, []);
  return {
    id: m.conditionId,
    event: m.eventId || m.conditionId,
    category,
    question: m.question,
    yesTokenId: m.yesTokenId,
    startMs,
    endMs,
    closedMs,
    payoutYes,
    feeRate: m.feeRate,
    sports: category === 'sports' || /sports/i.test(String(raw.feeType ?? '')),
    volumeUsd: Number(raw.volumeNum ?? raw.volume ?? 0) || 0,
    negRisk: m.negRisk,
    yesNo: outcomes.some(o => /^yes$/i.test(o)),
  };
}

type ReadRow = (raw: Raw) => Resolved | undefined;

async function listWindow(fromMs: number, toMs: number, minVolume: number, closed: boolean, read: ReadRow): Promise<{ rows: Resolved[]; seen: number }> {
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const base = `${config.polymarket.gammaUrl}/markets/keyset?closed=${closed}&limit=100&include_tag=true&end_date_min=${iso(fromMs)}&end_date_max=${iso(toMs - 1000)}&volume_num_min=${minVolume}`;
  const rows: Resolved[] = [];
  let seen = 0;
  let cursor = '';
  for (;;) {
    await listPace();
    const res = await retry(() => fetchJson<{ markets?: Raw[]; next_cursor?: string }>(cursor ? `${base}&after_cursor=${encodeURIComponent(cursor)}` : base, { timeoutMs: 45_000 }), {
      label: 'gamma.keyset',
      attempts: 8, // a 429 in one of hundreds of windows must not cost the run
    });
    const page = res.markets ?? [];
    seen += page.length;
    for (const raw of page) {
      const m = read(raw);
      if (m) rows.push(m);
    }
    if (page.length < 100 || !res.next_cursor || res.next_cursor === cursor) return { rows, seen };
    cursor = res.next_cursor;
  }
}

function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** A reproducible sample of whole events, so no event is half in. */
export function sampleEvents<T extends { event: string }>(rows: T[], maxRows: number): T[] {
  const byEvent = new Map<string, T[]>();
  for (const r of rows) byEvent.set(r.event, [...(byEvent.get(r.event) ?? []), r]);
  const out: T[] = [];
  for (const [, ms] of [...byEvent].sort((a, b) => fnv(a[0]) - fnv(b[0]) || (a[0] < b[0] ? -1 : 1))) {
    if (out.length >= maxRows) break;
    out.push(...ms);
  }
  return out;
}

/**
 * Every resolved non-game market whose END DATE falls in [fromMs, toMs), with
 * at least `minDays` of life. Selecting by end date matters: by closing date
 * the sample would favour markets that resolved early, which are mostly the
 * ones where something happened.
 */
export const listResolved = (fromMs: number, toMs: number, opts: ListOptions) => listMarkets(fromMs, toMs, opts, true, toResolved);

export async function listOpen(fromMs: number, toMs: number, opts: ListOptions): Promise<Resolved[]> {
  const nowMs = Date.now();
  return (await listMarkets(fromMs, toMs, opts, false, raw => toUnsettled(raw, nowMs))).rows;
}

/** Markets of the same window that have no payout yet, still open or closed and undecided. */
export async function listUnsettled(fromMs: number, toMs: number, opts: ListOptions): Promise<Resolved[]> {
  const nowMs = Date.now();
  const undecided = await listMarkets(fromMs, toMs, opts, true, raw => toUnsettled(raw, nowMs));
  return [...(await listOpen(fromMs, toMs, opts)), ...undecided.rows];
}

interface ListOptions {
  minVolume: number;
  minDays: number;
}

async function listMarkets(fromMs: number, toMs: number, opts: ListOptions, closed: boolean, read: ReadRow): Promise<{ rows: Resolved[]; seen: number }> {
  const gate = limiter(8);
  const windows: [number, number][] = [];
  for (let t = fromMs; t < toMs; t += 3 * DAY_MS) windows.push([t, Math.min(toMs, t + 3 * DAY_MS)]);
  let done = 0;
  const parts = await Promise.all(
    windows.map(([a, b]) =>
      gate(async () => {
        const r = await listWindow(a, b, opts.minVolume, closed, read);
        if (++done % 20 === 0) log.info('listing', { windows: `${done}/${windows.length}` });
        return r;
      })
    )
  );
  const byId = new Map<string, Resolved>();
  for (const p of parts) for (const m of p.rows) if (m.endMs - m.startMs >= opts.minDays * DAY_MS) byId.set(m.id, m);
  return { rows: [...byId.values()], seen: parts.reduce((s, p) => s + p.seen, 0) };
}

/** Spaces request starts so a long run stays under the venue's limit. */
function pacer(perSec: number) {
  let next = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + 1000 / perSec;
    if (at > now) await sleep(at - now);
  };
}
// near-empty windows answer at once and would run into the listing limit
const listPace = pacer(12);

interface HistoryPage {
  data?: { timestamp?: number; price?: number | string }[];
  pagination?: { has_more?: boolean; next_cursor?: string | null };
}

async function historyPages(query: string): Promise<TapePoint[]> {
  const base = `${config.polymarket.dataApiUrl}/v2/prices-history?${query}`;
  const out: TapePoint[] = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const res = await retry(() => fetchJson<HistoryPage>(cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base, { timeoutMs: 30_000 }), { label: 'data.history', attempts: 8 });
    out.push(...parsePriceHistory(res));
    cursor = res.pagination?.has_more && res.pagination.next_cursor ? String(res.pagination.next_cursor) : '';
    if (!cursor) break;
  }
  return out;
}

/** The whole life of a market at the permanent 12-hour grain. */
export const lifeHistory = (tokenId: string) => historyPages(`token_id=${tokenId}&interval=max&bucket_seconds=43200`);

/** A window at the finest grain the venue still holds for it. */
export async function windowHistory(tokenId: string, fromMs: number, toMs: number): Promise<{ points: TapePoint[]; bucketSec: number }> {
  for (const bucketSec of [60, 300, 1800]) {
    const points: TapePoint[] = [];
    for (let a = fromMs; a < toMs; a += 14 * DAY_MS) {
      const b = Math.min(toMs, a + 14 * DAY_MS);
      points.push(...(await historyPages(`token_id=${tokenId}&start=${Math.floor(a / 1000)}&end=${Math.ceil(b / 1000)}&bucket_seconds=${bucketSec}`)));
    }
    if (points.length > 0) return { points, bucketSec };
  }
  return { points: [], bucketSec: 0 };
}

/** Price lives already fetched, so an interrupted run can pick up where it stopped. */
export interface TapeCache {
  get(tokenId: string): TapePoint[] | undefined;
  put(tokenId: string, points: TapePoint[]): void;
}

/** Attach price tapes. Markets with no history are dropped and counted. */
export async function withTapes(rows: Resolved[], cache?: TapeCache): Promise<{ markets: (Resolved & ResolvedMarket)[]; noHistory: number; failed: number }> {
  const gate = limiter(12);
  const pace = pacer(18);
  let done = 0;
  let noHistory = 0;
  let failed = 0;
  const out = await Promise.all(
    rows.map(r =>
      gate(async () => {
        try {
          let points = cache?.get(r.yesTokenId);
          if (!points) {
            await pace();
            points = await lifeHistory(r.yesTokenId);
            cache?.put(r.yesTokenId, points);
          }
          const tape = new PriceTape(points);
          if (++done % 1000 === 0) log.info('history', { markets: `${done}/${rows.length}` });
          if (tape.size === 0) {
            noHistory++;
            return undefined;
          }
          return { ...r, tape };
        } catch (err) {
          failed++;
          log.warn('history failed', { market: r.id.slice(0, 10), err: String(err).slice(0, 120) });
          return undefined;
        }
      })
    )
  );
  return { markets: out.filter((x): x is Resolved & ResolvedMarket => x !== undefined), noHistory, failed };
}

/** Half the quoted spread of open non-sports favourites inside the carry band right now. */
export async function liveHalfSpread(pages = 20): Promise<{ median: number; p75: number; n: number }> {
  const halves: number[] = [];
  for (let page = 0; page < pages; page++) {
    const rows = await retry(() => fetchJson<Raw[]>(`${config.polymarket.gammaUrl}/markets?active=true&closed=false&limit=100&offset=${page * 100}&order=volume24hr&ascending=false&include_tag=true`, { timeoutMs: 30_000 }), {
      label: 'gamma.markets',
    });
    for (const raw of rows ?? []) {
      const m = fromGamma(raw);
      if (!m || isGame(raw) || marketCategory(raw) === 'sports' || !(m.bestAsk > m.bestBid)) continue;
      const mid = (m.bestBid + m.bestAsk) / 2;
      const fav = Math.max(mid, 1 - mid);
      if (fav >= 0.95 && fav < 0.995) halves.push((m.bestAsk - m.bestBid) / 2);
    }
    if ((rows ?? []).length < 100) break;
  }
  halves.sort((a, b) => a - b);
  const q = (p: number) => halves[Math.min(halves.length - 1, Math.floor(p * halves.length))] ?? NaN;
  return { median: q(0.5), p75: q(0.75), n: halves.length };
}
