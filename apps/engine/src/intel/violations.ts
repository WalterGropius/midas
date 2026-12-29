// How often do structural violations open, and for how long? Every five minutes
// for one week this prices every mutually exclusive event and every ladder
// ("above 100k" / "above 110k", "by June" / "by March") on Polymarket, checks
// what contradicts itself against full books, and records it: when it opened,
// how many scans in a row saw it, and the most it was worth. At the end of the
// week it closes the record, writes one row to the trial ledger and stops.
//
// It never trades and never alerts. The arbitrage scanner (intel/arb.ts) is a
// separate thing: that one looks at the busiest events only and does trade.
//
// Being polite: the list of events is 45 MB compressed, so it is read every two
// hours and kept in memory (losing it costs one re-read); in between, a scan is
// about a hundred small price requests. An event is therefore first seen up to
// two hours after it is listed.
import { complementBook, findLadders, makeFeeFn, profitAtDepth, SCAN_EVERY_MIN, screenBaskets, takeDisjoint, violationReport, type BasketPlan, type FeeFn, type ScanWindow } from '@midas/core';
import type { FittedParamInput, ShadowCandidate, ShadowCandidateInput, ShadowSightingInput, StrategyTrialInput } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import type { Handler } from '../ledger/types';
import type { Conn } from '../stdb';
import { fetchJson, retry, safeJson } from '../util/async';
import { input } from '../util/inputs';
import { msFromTs } from '../util/time';
import { fromGamma, groupFromGammaEvent } from '../venues/polymarket';
import { bestPrices, fetchBooks, type BestPrices } from '../venues/polymarket-batch';
import type { Book } from '../venues';

const DAY_MS = 86_400_000;
const CATALOGUE_MS = 2 * 3_600_000;
export const VIOLATION = 'violation';
export const WINDOW_KEY = 'violations:window';
/** a sighting older than this is not the previous scan's */
const CONSECUTIVE_MS = 1.5 * SCAN_EVERY_MIN * 60_000;
/** under a cent is rounding, not an opportunity */
const MIN_PROFIT_USD = 0.01;
/** Gamma's tag for the one-market "up or down" events: half the list, and nothing in it to compare */
const UP_OR_DOWN_TAG = 102127;

interface Leg {
  conditionId: string;
  yes: string;
  no: string;
  fee: FeeFn;
  minShares: number;
}

/** A set of markets whose prices constrain each other. */
export interface Structure {
  /** stable across scans; the candidate key is built from it */
  id: string;
  kind: 'yes-basket' | 'no-basket' | 'ladder';
  eventId: string;
  title: string;
  legs: Leg[];
  /** ladders only */
  pairs: { wide: Leg; narrow: Leg }[];
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9<>]+/g, '-');

/** What one Gamma event offers to check. */
export function structuresOf(ev: Record<string, any>): Structure[] {
  const eventId = String(ev.id ?? '');
  const title = String(ev.title ?? '');
  const leg = (m: { conditionId: string; yesTokenId: string; noTokenId: string; feeRate: number; minOrderSize: number }): Leg => ({
    conditionId: m.conditionId,
    yes: m.yesTokenId,
    no: m.noTokenId,
    fee: makeFeeFn(m.feeRate, 'pq'),
    minShares: m.minOrderSize,
  });
  if (ev.negRisk) {
    const group = groupFromGammaEvent(ev);
    if (!group?.mutuallyExclusive || group.markets.length < 2) return [];
    const base = { eventId, title, legs: group.markets.map(leg), pairs: [] };
    const no: Structure = { ...base, id: `no:${eventId}`, kind: 'no-basket' };
    return group.exhaustive ? [no, { ...base, id: `yes:${eventId}`, kind: 'yes-basket' }] : [no];
  }
  const rungs = ((ev.markets ?? []) as Record<string, any>[])
    .filter(raw => /^\[\s*"yes"/i.test(typeof raw.outcomes === 'string' ? raw.outcomes : JSON.stringify(raw.outcomes ?? [])))
    .map(raw => fromGamma(raw, ev))
    .filter(m => m?.active)
    .map(m => ({ market: leg(m!), question: m!.question, endMs: Date.parse(m!.endDate) }));
  return findLadders(rungs).map((l, i, all) => {
    const id = `ladder:${eventId}:${slug(l.template)}`;
    // the same wording read at two end dates gives two ladders
    const twin = all.slice(0, i).filter(x => slug(x.template) === slug(l.template)).length;
    const legs = new Map(l.pairs.flatMap(p => [p.wide, p.narrow]).map(x => [x.conditionId, x]));
    return { id: twin ? `${id}-${twin}` : id, kind: 'ladder', eventId, title: `${title}: ${l.template}`, legs: [...legs.values()], pairs: l.pairs };
  });
}

/** Every structure the venue lists right now. With `scanStructures`, a live check that needs no database. */
export async function fetchStructures(): Promise<Structure[]> {
  const out: Structure[] = [];
  const base = `${config.polymarket.gammaUrl}/events/keyset?closed=false&active=true&limit=100&exclude_tag_id=${UP_OR_DOWN_TAG}`;
  let cursor = '';
  for (;;) {
    const page = await retry(() => fetchJson<{ events?: Record<string, any>[]; next_cursor?: string }>(cursor ? `${base}&after_cursor=${encodeURIComponent(cursor)}` : base, { timeoutMs: 45_000 }), { label: 'gamma.events' });
    for (const ev of page.events ?? []) out.push(...structuresOf(ev));
    if (!page.next_cursor || page.next_cursor === cursor) return out;
    cursor = page.next_cursor;
  }
}

export interface Violation {
  structure: Structure;
  /** complete sets (basket) or pairs, their cost with fees, and what is left of the payout */
  sets: number;
  costUsd: number;
  feeUsd: number;
  profitUsd: number;
  /** cost of the first set, fees included, against its payout */
  topCost: number;
  payoutPerSet: number;
  legs: { conditionId: string; buy: 'YES' | 'NO'; avgPrice: number; shares: number }[];
}

export interface Market {
  prices(tokens: Iterable<string>): Promise<Map<string, BestPrices>>;
  books(tokens: Iterable<string>): Promise<Map<string, Book>>;
}

const venue: Market = { prices: bestPrices, books: fetchBooks };

/**
 * One scan. Best prices screen everything; what looks violated is priced again
 * on books fetched right after. `unknown` holds structures the venue did not
 * answer for: they are neither open nor gone.
 */
export async function scanStructures(structures: Structure[], market: Market = venue): Promise<{ found: Violation[]; unknown: Set<string>; screened: number }> {
  const quotes = await market.prices(structures.flatMap(s => s.legs.map(l => l.yes)));
  const unknown = new Set<string>();
  const suspects: { s: Structure; pairs: Structure['pairs'] }[] = [];
  for (const s of structures) {
    if (s.legs.some(l => !quotes.has(l.yes))) {
      unknown.add(s.id);
      continue;
    }
    const q = (l: Leg) => quotes.get(l.yes)!;
    if (s.kind === 'ladder') {
      // a NO ask is the complement of a YES bid
      const pairs = s.pairs.filter(({ wide, narrow }) => (q(wide).ask ?? 1) + 1 - (q(narrow).bid ?? 0) < 1);
      if (pairs.length) suspects.push({ s, pairs });
    } else {
      const screen = screenBaskets(s.legs.map(l => ({ bid: q(l).bid ?? NaN, ask: q(l).ask ?? NaN })), 0);
      if (s.kind === 'yes-basket' ? screen.yes : screen.no) suspects.push({ s, pairs: [] });
    }
  }
  const books = await market.books(suspects.flatMap(({ s, pairs }) => (s.kind === 'ladder' ? pairs.flatMap(p => [p.wide.yes, p.narrow.yes]) : s.legs.map(l => l.yes))));
  const price = (l: Leg, buy: 'YES' | 'NO') => {
    const b = books.get(l.yes)!;
    return { id: l.conditionId, asks: buy === 'YES' ? b.asks : complementBook(b.bids), fee: l.fee, minShares: b.minOrderSize ?? l.minShares };
  };
  const found: Violation[] = [];
  for (const { s, pairs } of suspects) {
    const used = s.kind === 'ladder' ? pairs.flatMap(p => [p.wide, p.narrow]) : s.legs;
    if (used.some(l => !books.has(l.yes))) {
      unknown.add(s.id);
      continue;
    }
    const plans: { plan: BasketPlan; buys: ('YES' | 'NO')[] }[] = [];
    if (s.kind === 'ladder') {
      const priced = pairs.map(p => {
        const plan = profitAtDepth('yes', [price(p.wide, 'YES'), price(p.narrow, 'NO')]);
        return { plan, wide: p.wide.conditionId, narrow: p.narrow.conditionId, profitUsd: plan.profitUsd };
      });
      plans.push(...takeDisjoint(priced).map(p => ({ plan: p.plan, buys: ['YES', 'NO'] as ('YES' | 'NO')[] })));
    } else {
      const buy = s.kind === 'yes-basket' ? 'YES' : 'NO';
      plans.push({ plan: profitAtDepth(buy === 'YES' ? 'yes' : 'no', s.legs.map(l => price(l, buy))), buys: s.legs.map(() => buy) });
    }
    const profitUsd = plans.reduce((t, p) => t + p.plan.profitUsd, 0);
    if (profitUsd < MIN_PROFIT_USD) continue;
    const best = plans[0].plan;
    found.push({
      structure: s,
      sets: plans.reduce((t, p) => t + p.plan.sets, 0),
      costUsd: plans.reduce((t, p) => t + p.plan.costUsd, 0),
      feeUsd: plans.reduce((t, p) => t + p.plan.feeUsd, 0),
      profitUsd,
      topCost: best.topCostPerSet,
      payoutPerSet: best.payoutPerSet,
      legs: plans.flatMap(p => p.plan.legs.map((l, i) => ({ conditionId: l.id, buy: p.buys[i], avgPrice: l.avgPrice, shares: l.shares }))),
    });
  }
  return { found, unknown, screened: suspects.length };
}

const structureOf = (key: string) => key.slice(VIOLATION.length + 1, key.lastIndexOf(':'));

/** What a scan changes in the record: new rows, repeated sightings, and rows that are over. */
export function recordScan(open: Pick<ShadowCandidate, 'key' | 'lastSeenAt'>[], found: Violation[], unknown: ReadonlySet<string>, nowMs: number): { rows: ShadowCandidateInput[]; sightings: ShadowSightingInput[] } {
  const rows: ShadowCandidateInput[] = [];
  const sightings: ShadowSightingInput[] = [];
  const byId = new Map(found.map(v => [v.structure.id, v]));
  const standing = new Set<string>();
  for (const row of open) {
    const id = structureOf(row.key);
    const v = byId.get(id);
    const consecutive = nowMs - msFromTs(row.lastSeenAt) <= CONSECUTIVE_MS;
    if (v && consecutive) {
      standing.add(id);
      sightings.push({ key: row.key, edgeUsd: v.profitUsd, ended: false });
    } else if (v || !unknown.has(id) || !consecutive) sightings.push({ key: row.key, edgeUsd: 0, ended: true });
  }
  for (const v of found) {
    if (standing.has(v.structure.id)) continue;
    const s = v.structure;
    rows.push({
      key: `${VIOLATION}:${s.id}:${Math.floor(nowMs / 60_000)}`,
      kind: VIOLATION,
      // left empty on purpose: a violation is over when prices agree again, and
      // no resolution may score it. The legs are in `detail`.
      conditionId: '',
      eventId: s.eventId,
      grp: s.kind,
      outcome: '',
      title: s.title,
      entryPrice: v.topCost,
      midPrice: 0,
      feePerShare: v.feeUsd / v.sets,
      edgeUsd: v.profitUsd,
      detail: JSON.stringify({ sets: v.sets, costUsd: v.costUsd, profitUsd: v.profitUsd, payoutPerSet: v.payoutPerSet, legCount: v.legs.length, legs: v.legs.slice(0, 12) }),
    });
  }
  return { rows, sightings };
}

export function scanWindow(conn: Conn): ScanWindow | undefined {
  const row = conn.db.fittedParam.key.find(WINDOW_KEY);
  return row ? safeJson<ScanWindow | undefined>(row.value, undefined) : undefined;
}

const over = (w: ScanWindow, nowMs: number) => nowMs >= w.startMs + config.violations.days * DAY_MS;

/** True until the week is over and its record is closed. A longer MIDAS_VIOLATION_SCAN_DAYS reopens it. */
export function violationsDue(conn: Conn, nowMs = Date.now()): boolean {
  if (!(config.violations.days > 0)) return false;
  const w = scanWindow(conn);
  return !w || !over(w, nowMs) || w.closedMs === undefined;
}

const openRows = (conn: Conn) => [...conn.db.shadowCandidate.kind.filter(VIOLATION)].filter(r => r.status === 'open');

async function saveWindow(ctx: Pick<EngineCtx, 'conn'>, w: ScanWindow) {
  const row = input<FittedParamInput>({ key: WINDOW_KEY, kind: 'scan-window', value: JSON.stringify(w), n: w.scans, clusters: 0, inUse: false, detail: '{}' });
  await ctx.conn.reducers.upsertFittedParams({ rows: [row] });
}

/** Ends what is still open and writes the verdict down. */
async function closeWindow(ctx: Pick<EngineCtx, 'conn'>, w: ScanWindow, nowMs: number) {
  const open = openRows(ctx.conn);
  if (open.length) await ctx.conn.reducers.sightShadowCandidates({ sightings: open.map(r => ({ key: r.key, edgeUsd: 0, ended: true })) });
  const closed: ScanWindow = { ...w, days: config.violations.days, closedMs: nowMs };
  const report = violationReport(ctx.conn.db.shadowCandidate.kind.filter(VIOLATION), closed);
  // too few scans answer nothing, so they are not a trial either
  if (!report.verdict.startsWith('inconclusive')) {
    const passed = report.verdict.startsWith('passed');
    await ctx.conn.reducers.recordStrategyTrials({
      trials: [
        input<StrategyTrialInput>({
          id: `violations:${w.startMs}`,
          family: 'structural-violations',
          variant: `every ${SCAN_EVERY_MIN} min, seen twice, $ a day at depth`,
          source: 'shadow',
          n: report.groups.reduce((s, g) => s + g.opened, 0),
          clusters: report.groups.reduce((s, g) => s + g.persisted, 0),
          effect: report.usdPerDay,
          // an amount against a fixed bar, not a test: there is no p-value to deflate
          passedRaw: passed,
          passedDeflated: passed,
          detail: JSON.stringify({ verdict: report.verdict, scans: report.scans, groups: report.groups }),
        }),
      ],
    });
  }
  await saveWindow(ctx, closed);
  return report;
}

let catalogue: { atMs: number; structures: Structure[] } | undefined;

export const scanViolations: Handler = async ctx => {
  const w = scanWindow(ctx.conn);
  if (w && over(w, Date.now())) return { result: { closed: (await closeWindow(ctx, w, Date.now())).verdict } };
  if (!catalogue || Date.now() - catalogue.atMs > CATALOGUE_MS) catalogue = { atMs: Date.now(), structures: await fetchStructures() };
  const { structures } = catalogue;
  const { found, unknown, screened } = await scanStructures(structures);
  // a scan that could not see half the market says nothing about what is open
  if (structures.length === 0 || unknown.size > structures.length / 2) throw new Error(`scan incomplete: ${unknown.size} of ${structures.length} structures unknown`);
  const nowMs = Date.now();
  const { rows, sightings } = recordScan(openRows(ctx.conn), found, unknown, nowMs);
  if (sightings.length) await ctx.conn.reducers.sightShadowCandidates({ sightings });
  if (rows.length) await ctx.conn.reducers.insertShadowCandidates({ rows });
  await saveWindow(ctx, { startMs: w?.startMs ?? nowMs, scans: (w?.scans ?? 0) + 1, days: config.violations.days });
  return { result: { structures: structures.length, screened, found: found.length, opened: rows.length, unknown: unknown.size, profitUsd: found.reduce((s, v) => s + v.profitUsd, 0) } };
};
