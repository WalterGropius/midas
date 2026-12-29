// Where scheduled events come from. Every source is public, official for what it
// says, and allows automated reading (all read 2026-12-29):
//
//   polymarket — Gamma's `gameStartTime` on a sports market is the start of the
//                game. An event's `startTime` is not used: on an election it is
//                a nominal noon, on a "how many posts" market the window's start.
//   fomc       — federalreserve.gov's meeting calendar. Board material is in the
//                public domain. The page gives dates; the statement comes out at
//                2:00 p.m. New York time on the last day, as the Board's own
//                calendar.json says for all eight meetings of 2026.
//   nyfed      — the New York Fed's economic indicators calendar, whose terms
//                allow access "through an automated process". It lists the
//                releases of other agencies only for the current month, so it
//                catches a release that was moved, not next month's.
//                © Federal Reserve Bank of New York; subject to the Terms of
//                Use at newyorkfed.org.
//   omb        — the White House Schedule of Release Dates for Principal Federal
//                Economic Indicators, published once a year as a PDF and copied
//                into the table below.
//
// Left out: bls.gov, the first-hand source for CPI and the jobs report. It
// answers automated requests without the owner's contact details with "Access
// Denied", and that is its policy, not a fault to work around. Court dates and
// debates have no machine-readable official source that was found.
import { easternMs, MACRO_TITLES, type MacroTopic } from '@midas/core';
import { config } from '../config';
import { defaultFetch, fetchText, type FetchLike } from '../equities/http';
import { fetchJson } from '../util/async';

export interface Catalyst {
  key: string;
  title: string;
  kind: 'macro' | 'sports';
  startMs: number;
  eventId: string;
  conditionIds: string[];
  source: string;
  sourceUrl: string;
}

const FOMC_URL = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm';
const NYFED_URL = 'https://www.newyorkfed.org/research/calendars/nationalecon_cal';
const OMB_URL = 'https://www.whitehouse.gov/wp-content/uploads/2026/10/FY2027-PFEI.pdf';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthNo = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
const isoDay = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function macro(source: string, sourceUrl: string, topic: MacroTopic, day: string, time: string): Catalyst {
  return { key: `${source}:${topic}:${day}`, title: MACRO_TITLES[topic], kind: 'macro', startMs: easternMs(day, time), eventId: '', conditionIds: [], source, sourceUrl };
}

/** Meetings as "January 26-27" or "Apr/May 30-1" under a heading per year; the last day is the decision. */
export function parseFomc(html: string): Catalyst[] {
  const out: Catalyst[] = [];
  const years = html.split(/(\d{4}) FOMC Meetings/);
  for (let i = 1; i < years.length; i += 2) {
    const rows = years[i + 1].matchAll(/fomc-meeting__month[^>]*>\s*<strong>([^<]+)<\/strong>[\s\S]*?fomc-meeting__date[^>]*>([^<]*)</g);
    for (const [, month, days] of rows) {
      // "22 (notation vote)" is not a meeting
      const d = /^\s*(?:\d{1,2}-)?(\d{1,2})\*?\s*$/.exec(days);
      const m = monthNo(month.split('/').pop()!.trim());
      if (d && m > 0) out.push(macro('fomc', FOMC_URL, 'fomc', isoDay(Number(years[i]), m, Number(d[1])), '14:00'));
    }
  }
  return out;
}

const NYFED_TOPICS: [string, MacroTopic][] = [['Consumer Price Index', 'cpi'], ['Employment Situation', 'jobs']];

/** One month as a table of days, each release followed by its New York time: `CPI</a><br/>(08:30)`. */
export function parseNyFed(html: string): Catalyst[] {
  const head = /class="ts-data-table-head">\s*<div[^>]*>\s*([A-Z][a-z]+) (\d{4})\s*</.exec(html);
  if (!head) throw new Error('nyfed: no month heading');
  const m = monthNo(head[1]);
  const out: Catalyst[] = [];
  for (const [, day, cell] of html.matchAll(/<div>(\d{2})\s([\s\S]*?)<\/div>/g)) {
    for (const [name, topic] of NYFED_TOPICS) {
      const at = new RegExp(`>${name}</a>(?:\\s|<[^>]*>)*\\((\\d{2}:\\d{2})\\)`).exec(cell);
      if (at) out.push(macro('nyfed', NYFED_URL, topic, isoDay(Number(head[2]), m, Number(day)), at[1]));
    }
  }
  return out;
}

/**
 * Day of the month, January to December. Copied from the OMB schedule for 2027
 * (PDF of 2026-10-01). The PDF gives days; both releases come out at 8:30 a.m.
 */
const OMB: { year: number; days: Partial<Record<MacroTopic, number[]>> }[] = [
  {
    year: 2027,
    days: {
      jobs: [8, 5, 5, 2, 7, 4, 2, 6, 3, 8, 5, 3],
      cpi: [13, 11, 10, 13, 12, 10, 14, 11, 14, 14, 10, 10],
    },
  },
];

export function ombReleases(): Catalyst[] {
  return OMB.flatMap(({ year, days }) =>
    (Object.keys(days) as MacroTopic[]).flatMap(topic => days[topic]!.map((d, i) => macro('omb', OMB_URL, topic, isoDay(year, i + 1, d), '08:30')))
  );
}

/** One catalyst per market with a game start, so a market added later never overwrites another's. */
export function parseGames(rows: Record<string, any>[]): Catalyst[] {
  const out: Catalyst[] = [];
  for (const r of rows) {
    // "2026-12-29 19:00:00+00"
    const startMs = Date.parse(String(r.gameStartTime ?? '').replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
    if (!r.conditionId || !Number.isFinite(startMs)) continue;
    const event = r.events?.[0];
    out.push({
      key: `polymarket:${r.conditionId}`,
      title: String(event?.title ?? r.question ?? ''),
      kind: 'sports',
      startMs,
      eventId: String(event?.id ?? ''),
      conditionIds: [String(r.conditionId)],
      source: 'polymarket',
      sourceUrl: `https://polymarket.com/event/${event?.slug ?? r.slug ?? ''}`,
    });
  }
  return out;
}

async function games(conditionIds: string[]): Promise<Catalyst[]> {
  const ids = conditionIds.filter(id => id.startsWith('0x'));
  const out: Catalyst[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    const qs = ids.slice(i, i + 20).map(c => `condition_ids=${encodeURIComponent(c)}`).join('&');
    out.push(...parseGames((await fetchJson<Record<string, any>[]>(`${config.polymarket.gammaUrl}/markets?${qs}&limit=100`, { timeoutMs: 30_000 })) ?? []));
  }
  return out;
}

export interface CatalystSource {
  id: string;
  load(watched: string[], fetchFn?: FetchLike): Promise<Catalyst[]>;
}

const page = (url: string, parse: (html: string) => Catalyst[]) => async (_watched: string[], fetchFn: FetchLike = defaultFetch) =>
  parse((await fetchText(fetchFn, url, { headers: { 'User-Agent': config.feedHttp.userAgent } })).text);

export const CATALYST_SOURCES: CatalystSource[] = [
  { id: 'polymarket', load: games },
  { id: 'fomc', load: page(FOMC_URL, parseFomc) },
  { id: 'nyfed', load: page(NYFED_URL, parseNyFed) },
  { id: 'omb', load: async () => ombReleases() },
];
