// Supplier → customer links from SEC filings. Companies must disclose any
// customer worth 10% or more of revenue, usually in one sentence of the 10-K
// ("X accounted for 23% of net revenue"). Those sentences are the raw material
// of the customer-momentum playbook in @midas/core.
//
// Extraction is by rule, not by model, and errs toward saying less:
//   - a customer the filing does not name is recorded as unnamed, never guessed;
//   - a name becomes a ticker only by exact match, after stripping legal
//     suffixes, against the SEC's own ticker file (or a caller-supplied alias
//     table that a person has checked); anything else is returned unresolved;
//   - every link carries its evidence sentence and accession number, and is
//     dated one day after the filing date — after EDGAR's last acceptance for
//     that date — so a replay cannot use a link before it was public.
//
// SEC fair access: a descriptive User-Agent (the caller's) and at most 10
// requests a second. All requests from this process share one gate.
import { retry, sleep } from '../util/async';
import { logger } from '../log';
import { defaultFetch, fetchText, type FetchLike } from './http';

const log = logger('edgar');

const TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';
const DAY_MS = 86_400_000;

export interface EdgarOptions {
  /** required by the SEC: who is asking and how to reach them */
  userAgent: string;
  fetch?: FetchLike;
  /** pause between requests; 150 ms keeps well under 10 requests a second */
  delayMs?: number;
  timeoutMs?: number;
  /** retries on 429 / 5xx; 1 = none */
  attempts?: number;
}

let gate: Promise<void> = Promise.resolve();

async function edgarGet(url: string, opts: EdgarOptions): Promise<string> {
  if (!opts.userAgent?.trim()) throw new Error('EDGAR requests need a User-Agent with contact details');
  const delay = opts.delayMs ?? 150;
  const turn = gate;
  let release!: () => void;
  gate = new Promise<void>(r => (release = r));
  await turn;
  try {
    const { text } = await retry(
      () =>
        fetchText(opts.fetch ?? defaultFetch, url, {
          headers: { 'User-Agent': opts.userAgent, Accept: 'application/json, text/html, */*' },
          timeoutMs: opts.timeoutMs ?? 30_000,
        }),
      { attempts: opts.attempts ?? 3, baseMs: 1_000, label: 'edgar' }
    );
    return text;
  } finally {
    if (delay > 0) void sleep(delay).then(release);
    else release();
  }
}

// ───────────────────────── tickers ─────────────────────────

export interface TickerEntry {
  ticker: string;
  cik: number;
  title: string;
}

export interface TickerIndex {
  byTicker: Map<string, TickerEntry>;
  /** normalized company name → every distinct company (CIK) carrying it */
  byName: Map<string, TickerEntry[]>;
}

const LEGAL_SUFFIX = new Set(['inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'ltd', 'limited', 'plc', 'llc', 'lp', 'nv', 'sa', 'ag', 'se']);

/** Lower case, punctuation to spaces, leading "the" and trailing legal forms removed. */
export function normalizeCompanyName(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (words[0] === 'the') words.shift();
  // "L.P." and "N.V." arrive as two one-letter words
  for (;;) {
    const n = words.length;
    if (n > 1 && LEGAL_SUFFIX.has(words[n - 1])) words.pop();
    else if (n > 2 && LEGAL_SUFFIX.has(words[n - 2] + words[n - 1])) words.splice(n - 2);
    else break;
  }
  return words.join(' ');
}

/** The SEC file is an object keyed "0", "1", … in descending market-cap order. */
export function parseTickerFile(json: unknown): TickerEntry[] {
  if (!json || typeof json !== 'object') return [];
  const out: TickerEntry[] = [];
  for (const row of Object.values(json as Record<string, unknown>)) {
    const r = row as { cik_str?: unknown; ticker?: unknown; title?: unknown };
    const cik = Number(r?.cik_str);
    if (typeof r?.ticker !== 'string' || !r.ticker || !Number.isInteger(cik) || cik <= 0) continue;
    out.push({ ticker: r.ticker.toUpperCase(), cik, title: typeof r.title === 'string' ? r.title : '' });
  }
  return out;
}

export function buildTickerIndex(entries: readonly TickerEntry[]): TickerIndex {
  const byTicker = new Map<string, TickerEntry>();
  const byName = new Map<string, TickerEntry[]>();
  for (const e of entries) {
    if (!byTicker.has(e.ticker)) byTicker.set(e.ticker, e);
    const key = normalizeCompanyName(e.title);
    if (!key) continue;
    const list = byName.get(key) ?? [];
    // share classes of one company (same CIK) are one name; the first listed wins
    if (!list.some(x => x.cik === e.cik)) byName.set(key, [...list, e]);
  }
  return { byTicker, byName };
}

export async function loadTickerIndex(opts: EdgarOptions): Promise<TickerIndex> {
  return buildTickerIndex(parseTickerFile(JSON.parse(await edgarGet(TICKERS_URL, opts))));
}

/**
 * Exact match on the normalized name only. Two different companies with the
 * same normalized name are ambiguous and resolve to nothing. `aliases` maps a
 * normalized name to a ticker for the cases a person has verified ("amazon").
 */
export function resolveCustomer(
  name: string,
  index: TickerIndex,
  aliases: Readonly<Record<string, string>> = {}
): TickerEntry | undefined {
  const key = normalizeCompanyName(name);
  if (!key) return undefined;
  if (Object.hasOwn(aliases, key)) return index.byTicker.get(aliases[key].toUpperCase());
  const hits = index.byName.get(key);
  return hits?.length === 1 ? hits[0] : undefined;
}

// ───────────────────────── filings ─────────────────────────

export interface FilingRef {
  cik: number;
  form: string;
  /** dashed, e.g. 0000004127-26-000055 */
  accession: string;
  /** YYYY-MM-DD */
  filingDate: string;
  /** end of the fiscal period the filing reports on */
  reportDate: string;
  /** when the filing counts as public for replays: filing date + 1 day, UTC */
  asOfMs: number;
  url: string;
}

interface SubmissionsJson {
  cik?: string | number;
  filings?: { recent?: Record<string, unknown[]> };
}

/** Filings of the given forms from a submissions document, newest first. */
export function parseSubmissions(json: unknown, forms: readonly string[] = ['10-K', '10-Q']): FilingRef[] {
  const sub = json as SubmissionsJson;
  const r = sub?.filings?.recent;
  const cik = Number(sub?.cik);
  if (!r || !Array.isArray(r.form) || !Number.isInteger(cik) || cik <= 0) return [];
  const out: FilingRef[] = [];
  for (let i = 0; i < r.form.length; i++) {
    const form = String(r.form[i]);
    const accession = String(r.accessionNumber?.[i] ?? '');
    const filingDate = String(r.filingDate?.[i] ?? '');
    const doc = String(r.primaryDocument?.[i] ?? '');
    const filedMs = Date.parse(`${filingDate}T00:00:00Z`);
    if (!forms.includes(form) || !/^\d{10}-\d{2}-\d{6}$/.test(accession) || !doc || !/^\d{4}-\d{2}-\d{2}$/.test(filingDate) || !Number.isFinite(filedMs)) continue;
    out.push({
      cik,
      form,
      accession,
      filingDate,
      reportDate: String(r.reportDate?.[i] ?? ''),
      asOfMs: filedMs + DAY_MS,
      url: `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replace(/-/g, '')}/${encodeURIComponent(doc)}`,
    });
  }
  return out.sort((a, b) => b.asOfMs - a.asOfMs);
}

/** Newest filing of each requested form, from the ~1,000 most recent filings. */
export async function latestFilings(
  cik: number,
  opts: EdgarOptions,
  forms: readonly string[] = ['10-K', '10-Q']
): Promise<Record<string, FilingRef | undefined>> {
  const url = `https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`;
  const all = parseSubmissions(JSON.parse(await edgarGet(url, opts)), forms);
  return Object.fromEntries(forms.map(f => [f, all.find(x => x.form === f)]));
}

// ───────────────────────── extraction ─────────────────────────

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—' };

/** Visible text of a filing: hidden XBRL, scripts and tags removed, whitespace collapsed. */
export function filingText(html: string): string {
  return html
    .replace(/<ix:header[\s\S]*?<\/ix:header>/gi, ' ')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n: string) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/ /g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(\d) %/g, '$1%')
    .trim();
}

export interface CustomerMention {
  /** as written in the filing, commas dropped; undefined = the filing does not name the customer */
  name?: string;
  /** share of revenue, 0..1; undefined when the sentence gives no single figure for this customer */
  revenueShare?: number;
  /** for unnamed mentions: how many customers the sentence speaks of */
  count?: number;
  /** the share is the combined figure for `count` customers, not each one's */
  aggregate?: boolean;
  /** fiscal year the figure belongs to, when the sentence says */
  year?: number;
  evidence: string;
}

const NUM = String.raw`\d{1,3}(?:\.\d+)?%`;
// The figure must follow the verb directly: "accounted for more than 10%" is a threshold, not a share.
const CLAIM = new RegExp(
  String.raw`\b(?:(?:accounted|accounting|account) for|represented|representing|contributed|comprised|constituted)\s+` +
    String.raw`(?:in (?:the )?aggregate\s+)?(?:approximately\s+|about\s+)?` +
    String.raw`(${NUM}(?:(?:,\s*and|,|\s+and)\s+(?:approximately\s+)?${NUM})*)` +
    String.raw`,?\s*(?:respectively,?\s*)?of\s+(?:(?:the Company['’]s|the|our|its|total|consolidated|net|gross)\s+){0,4}(?:revenues?|sales)\b`,
  'gi'
);
const NOT_A_CUSTOMER = /\b(outside|located|international|foreign|domestic|export|geograph\w*|ship-to|purchases?|suppliers?|vendors?)\b/i;
const COUNT_WORDS: Record<string, number> = { a: 1, one: 1, single: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
// up to three plain words may sit between the count and the noun: "one semiconductor solutions customer"
const UNNAMED = /\b(?:(a single|a|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:(?:of\s+)?[a-z’'-]+\s+){0,3})?customers?\b/gi;
// Capitalized words that open a sentence or label a period rather than name a company.
const STOP = new Set(
  ('during in for as of the a an and or no our we its it this that these those such each sales sale revenue revenues net total aggregate fiscal year years quarter ' +
    'customer customers company companys approximately one two three four five six seven eight nine ten first second third fourth additionally also however ' +
    'january february march april may june july august september october november december table contents item note part direct indirect ' +
    'respectively collectively together combined no none q1 q2 q3 q4').split(' ')
);

function namesIn(subject: string): string[] {
  const joined = subject.replace(/,\s+(Inc|Incorporated|Corp|Corporation|Co|Ltd|Limited|LLC|L\.P|PLC|plc|N\.V|S\.A)\b\.?/g, ' $1.');
  const out: string[] = [];
  for (const piece of joined.split(/[,;:()]|\s+and\s+/)) {
    for (const run of piece.match(/[A-Z][\w&.'’-]*(?:\s+[A-Z&][\w&.'’-]*)*/g) ?? []) {
      const words = run.split(/\s+/);
      while (words.length && STOP.has(words[0].toLowerCase().replace(/[^a-z0-9]/g, ''))) words.shift();
      const name = words.join(' ').replace(/[.,]+$/, '');
      // a lone letter is a placeholder label ("Customer A")
      if (name.replace(/[^A-Za-z]/g, '').length < 2 || /\d/.test(name)) continue;
      out.push(name);
    }
  }
  return out;
}

/**
 * Customer-concentration claims in filing text. Handles "X accounted for 23%
 * of net revenue", lists ("A, B and C contributed 20%, 16% and 11%,
 * respectively"), figures for several years (the latest year is taken) and
 * "sales to one customer represented …" (unnamed). Tables are not read.
 */
export function extractCustomerMentions(text: string): CustomerMention[] {
  const found: CustomerMention[] = [];
  for (const raw of text.split(/(?<=[.;])\s+(?=[A-Z])/)) {
    const sentence = raw.replace(/(\d)\s+percent\b/gi, '$1%');
    if (sentence.length > 700 || !sentence.includes('%')) continue;
    const years = [...new Set([...sentence.matchAll(/\b(20\d{2})\b/g)].map(m => Number(m[1])))];
    let from = 0;
    for (const m of sentence.matchAll(CLAIM)) {
      const subject = sentence.slice(from, m.index);
      from = m.index + m[0].length;
      if (NOT_A_CUSTOMER.test(subject)) continue;
      const shares = [...m[1].matchAll(/\d{1,3}(?:\.\d+)?(?=%)/g)].map(x => Math.round(Number(x[0]) * 1e4) / 1e6);
      if (shares.some(s => !(s > 0 && s <= 1))) continue;
      // several figures for one subject are one per fiscal year, in the order the years are named
      const latest = years.length === shares.length ? years.indexOf(Math.max(...years)) : 0;
      const year = years.length === shares.length ? years[latest] : years.length === 1 ? years[0] : undefined;
      const evidence = raw.trim();
      const names = namesIn(subject);
      if (names.length) {
        const each = names.length === shares.length && names.length > 1;
        names.forEach((name, i) =>
          found.push({
            name,
            revenueShare: each ? shares[i] : names.length === 1 ? shares[latest] : undefined,
            aggregate: names.length > 1 && !each ? true : undefined,
            year: each ? (years.length === 1 ? years[0] : undefined) : year,
            evidence,
          })
        );
        continue;
      }
      const u = [...subject.matchAll(UNNAMED)].pop();
      if (!u) continue;
      const word = u[1]?.toLowerCase().replace(/^a single$/, 'single');
      const count = word ? (COUNT_WORDS[word] ?? Number(word)) : undefined;
      if (count !== undefined && count > 1 && shares.length === count) {
        for (const s of shares) found.push({ revenueShare: s, count: 1, year: years.length === 1 ? years[0] : undefined, evidence });
      } else if (count === 1) {
        found.push({ revenueShare: shares[latest], count: 1, year, evidence });
      } else {
        found.push({ revenueShare: shares[latest], count, aggregate: true, year, evidence });
      }
    }
  }
  // A filing repeats last year's figures; keep each customer's latest year only.
  const current = Math.max(-Infinity, ...found.map(f => f.year ?? -Infinity));
  const yr = (f: CustomerMention) => f.year ?? current;
  const keyOf = (f: CustomerMention) =>
    f.name ? `n:${normalizeCompanyName(f.name)}` : `u:${f.count}:${f.aggregate}:${f.revenueShare}`;
  const newest = new Map<string, number>();
  for (const f of found) if (f.name) newest.set(keyOf(f), Math.max(newest.get(keyOf(f)) ?? -Infinity, yr(f)));
  const seen = new Set<string>();
  return found.filter(f => {
    const key = keyOf(f);
    if (yr(f) !== (f.name ? newest.get(key) : current) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A SupplyLink (see @midas/core equity.ts) with its provenance. */
export interface CustomerLink {
  supplier: string;
  customer: string;
  revenueShare?: number;
  asOfMs: number;
  /** `edgar:<accession>` */
  source: string;
  customerName: string;
  evidence: string;
  accession: string;
  filingDate: string;
  form: string;
}

export interface CustomerExtraction {
  supplier: string;
  filing: FilingRef;
  links: CustomerLink[];
  /** named in the filing but not matched to exactly one ticker */
  unresolved: CustomerMention[];
  /** disclosed without a name */
  unnamed: CustomerMention[];
}

export function linksFromMentions(
  supplier: string,
  filing: FilingRef,
  mentions: readonly CustomerMention[],
  index: TickerIndex,
  aliases?: Readonly<Record<string, string>>
): CustomerExtraction {
  const out: CustomerExtraction = { supplier, filing, links: [], unresolved: [], unnamed: [] };
  for (const m of mentions) {
    if (!m.name) {
      out.unnamed.push(m);
      continue;
    }
    const hit = resolveCustomer(m.name, index, aliases);
    if (!hit) {
      out.unresolved.push(m);
      continue;
    }
    if (hit.ticker === supplier || out.links.some(l => l.customer === hit.ticker)) continue;
    out.links.push({
      supplier,
      customer: hit.ticker,
      revenueShare: m.revenueShare,
      asOfMs: filing.asOfMs,
      source: `edgar:${filing.accession}`,
      customerName: m.name,
      evidence: m.evidence,
      accession: filing.accession,
      filingDate: filing.filingDate,
      form: filing.form,
    });
  }
  return out;
}

export interface CustomerLinkOptions extends EdgarOptions {
  /** reuse a loaded index; the ticker file is ~800 KB */
  index?: TickerIndex;
  /** 10-K by default: the annual report is where the 10% disclosure is required */
  form?: string;
  aliases?: Readonly<Record<string, string>>;
}

/** Latest filing of `form` for `ticker` → links. Undefined when the ticker or filing is unknown. */
export async function fetchCustomerLinks(ticker: string, opts: CustomerLinkOptions): Promise<CustomerExtraction | undefined> {
  const supplier = ticker.toUpperCase();
  const index = opts.index ?? (await loadTickerIndex(opts));
  const entry = index.byTicker.get(supplier);
  if (!entry) {
    log.warn('unknown ticker', { ticker: supplier });
    return undefined;
  }
  const form = opts.form ?? '10-K';
  const filing = (await latestFilings(entry.cik, opts, [form]))[form];
  if (!filing) {
    log.warn('no filing', { ticker: supplier, form });
    return undefined;
  }
  const mentions = extractCustomerMentions(filingText(await edgarGet(filing.url, opts)));
  const res = linksFromMentions(supplier, filing, mentions, index, opts.aliases);
  log.info('customer links', { ticker: supplier, accession: filing.accession, links: res.links.length, unresolved: res.unresolved.length, unnamed: res.unnamed.length });
  return res;
}
