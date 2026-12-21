// Why this exists: the strategy rethink (docs/strategy/2026-12-21-…) needs one
// reproducible sample of resolved Polymarket markets with their whole price
// life, to ask calibration questions the carry backtest (P06) did not ask.
// It is an offline analysis tool: it writes a JSONL file where it is told to
// and is never imported by the engine (hard rule 1 covers engine state).
//
// Method choices copied from P06 (apps/engine/src/backtest/history.ts, PR #71)
// so results are comparable: select by END DATE, not closing date (closing
// date favours markets where something happened early); sample whole events by
// a hash of the event id; 12-hour midpoints from data-api v2 (`interval=max`);
// games excluded. A 50/50 payout counts only when UMA says `resolved`.
//
// Usage: NODE_USE_ENV_PROXY=1 node scripts/strategy/fetch-resolved.mjs out.jsonl
//        [--from 2026-06-15] [--to 2026-12-14] [--min-volume 1000] [--max 12000]
//        [--min-days 50] keep only markets published to live at least this long
//        [--every 3]   keep every n-th 3-day end-date window (a whole-window
//                      sample: cheaper listing, no selection on the market)
import { createWriteStream } from 'node:fs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const OUT = process.argv[2];
const FROM = Date.parse(arg('from', '2026-06-15') + 'T00:00:00Z');
const TO = Date.parse(arg('to', '2026-12-14') + 'T00:00:00Z');
const MIN_VOL = Number(arg('min-volume', '1000'));
const MAX = Number(arg('max', '12000'));
const EVERY = Number(arg('every', '1'));
const MIN_DAYS = Number(arg('min-days', '0')); // published life, start → end date
const GAMMA = 'https://gamma-api.polymarket.com';
const DATA = 'https://data-api.polymarket.com';
const DAY = 86_400_000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJson(url, tries = 5) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(45_000), headers: { 'user-agent': 'research-client' } });
      if (!res.ok) throw new Error(`${res.status}`);
      return await res.json();
    } catch (e) {
      if (i >= tries - 1) throw e;
      await sleep(500 * 2 ** i);
    }
  }
}
function pool(n) {
  let active = 0; const q = [];
  const next = () => { if (active < n && q.length) { active++; q.shift()(); } };
  return fn => new Promise((res, rej) => { q.push(() => fn().then(res, rej).finally(() => { active--; next(); })); next(); });
}
function pacer(perSec) { let nextAt = 0; return async () => { const now = Date.now(); const at = Math.max(now, nextAt); nextAt = at + 1000 / perSec; if (at > now) await sleep(at - now); }; }
const parseMs = v => { const s = String(v ?? ''); return Date.parse(s.includes('T') ? s : s.replace(' ', 'T').replace(/\+00$/, 'Z')); };
const arr = v => { try { return Array.isArray(v) ? v : JSON.parse(v ?? '[]'); } catch { return []; } };
function fnv(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return h >>> 0; }

const TAGS = [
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
function category(raw) {
  const tags = (raw.tags ?? []).map(t => String(t.label ?? '').trim());
  for (const [re, name] of TAGS) if (tags.some(t => re.test(t))) return name;
  const fee = /^(sports|crypto|politics|economics|finance|culture|tech|weather|mentions)/.exec(String(raw.feeType ?? ''));
  return fee ? fee[1] : 'other';
}
function toRow(raw) {
  if (raw.sportsMarketType || raw.gameStartTime || raw.gameId || raw.events?.[0]?.gameId) return;
  const outcomes = arr(raw.outcomes), prices = arr(raw.outcomePrices).map(Number), tokens = arr(raw.clobTokenIds);
  if (outcomes.length !== 2 || tokens.length !== 2 || !raw.closed) return;
  const yi = outcomes.findIndex(o => /^yes$/i.test(o));
  if (yi < 0) return; // only Yes/No markets: "YES" has a meaning
  const y = prices[yi];
  const settled = String(raw.umaResolutionStatus ?? '').toLowerCase() === 'resolved';
  const payoutYes = y >= 0.99 ? 1 : y <= 0.01 ? 0 : Math.abs(y - 0.5) < 1e-9 && settled ? 0.5 : undefined;
  if (payoutYes === undefined) return;
  const startMs = parseMs(raw.startDate ?? raw.createdAt), endMs = parseMs(raw.endDate), closedMs = parseMs(raw.closedTime);
  if (![startMs, endMs, closedMs].every(Number.isFinite)) return;
  return {
    id: raw.conditionId, event: String(raw.events?.[0]?.id ?? raw.conditionId), eventTitle: raw.events?.[0]?.title ?? '',
    q: raw.question, cat: category(raw), tags: (raw.tags ?? []).map(t => t.label), negRisk: Boolean(raw.negRisk),
    feeRate: raw.feesEnabled === false ? 0 : Number(raw.feeSchedule?.rate ?? NaN), feeType: raw.feeType ?? null,
    startMs, endMs, closedMs, payoutYes, vol: Number(raw.volumeNum ?? raw.volume ?? 0) || 0, yesToken: tokens[yi],
  };
}
async function listWindow(a, b) {
  const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const base = `${GAMMA}/markets/keyset?closed=true&limit=100&include_tag=true&end_date_min=${iso(a)}&end_date_max=${iso(b - 1000)}&volume_num_min=${MIN_VOL}`;
  const rows = []; let seen = 0, cursor = '';
  for (;;) {
    const res = await getJson(cursor ? `${base}&after_cursor=${encodeURIComponent(cursor)}` : base);
    const page = res.markets ?? []; seen += page.length;
    for (const raw of page) { const r = toRow(raw); if (r) rows.push(r); }
    if (page.length < 100 || !res.next_cursor || res.next_cursor === cursor) return { rows, seen };
    cursor = res.next_cursor;
  }
}
async function history(token) {
  const base = `${DATA}/v2/prices-history?token_id=${token}&interval=max&bucket_seconds=43200`;
  const out = []; let cursor = '';
  for (let p = 0; p < 10; p++) {
    const res = await getJson(cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base);
    for (const h of res.data ?? []) { const t = Number(h.timestamp) * 1000, x = Number(h.price); if (t > 0 && x >= 0 && x <= 1) out.push([t, x]); }
    cursor = res.pagination?.has_more && res.pagination.next_cursor ? String(res.pagination.next_cursor) : '';
    if (!cursor) break;
  }
  return out.sort((x, y) => x[0] - y[0]);
}

const gate = pool(16); const windows = [];
for (let t = FROM, i = 0; t < TO; t += 3 * DAY, i++) if (i % EVERY === 0) windows.push([t, Math.min(TO, t + 3 * DAY)]);
let done = 0, seen = 0; const byId = new Map();
await Promise.all(windows.map(([a, b]) => gate(async () => {
  const r = await listWindow(a, b); seen += r.seen;
  for (const m of r.rows) if (m.endMs - m.startMs >= MIN_DAYS * DAY) byId.set(m.id, m);
  if (++done % 10 === 0) console.error(`listing ${done}/${windows.length} windows, ${byId.size} eligible of ${seen}`);
})));
const eligible = [...byId.values()];
const groups = new Map(); for (const r of eligible) groups.set(r.event, [...(groups.get(r.event) ?? []), r]);
const sample = [];
for (const [, ms] of [...groups].sort((a, b) => fnv(a[0]) - fnv(b[0]) || (a[0] < b[0] ? -1 : 1))) { if (sample.length >= MAX) break; sample.push(...ms); }
console.error(`seen ${seen}, eligible ${eligible.length} in ${groups.size} events, sampled ${sample.length}`);
const out = createWriteStream(OUT); const hg = pool(12), pace = pacer(18); let n = 0, empty = 0, failed = 0;
out.write(JSON.stringify({ meta: { fromMs: FROM, toMs: TO, minVolume: MIN_VOL, every: EVERY, seen, eligible: eligible.length, events: groups.size, sampled: sample.length, fetchedAt: new Date().toISOString() } }) + '\n');
await Promise.all(sample.map(r => hg(async () => {
  await pace();
  try { const tape = await history(r.yesToken); if (!tape.length) { empty++; return; } out.write(JSON.stringify({ ...r, tape }) + '\n'); }
  catch { failed++; }
  if (++n % 1000 === 0) console.error(`history ${n}/${sample.length} (empty ${empty}, failed ${failed})`);
})));
out.end(); console.error(`done: written ${n - empty - failed}, empty ${empty}, failed ${failed}`);
