// Why this exists: the E1 review (PREREGISTRATION.md here) needs the author's
// sample again PLUS what fetch-resolved.mjs throws away: markets with an end
// date in the window that are still open or closed without a 0/1 payout, the
// UMA status of each scored market, and a lower final-volume floor. Selection
// logic is copied from ../fetch-resolved.mjs; only standalone non-sports
// markets get a price history (the rule uses no others).
// Usage: NODE_USE_ENV_PROXY=1 node scripts/strategy/e1-review/fetch.mjs out.jsonl [--min-volume 500]
import { createWriteStream } from 'node:fs';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const OUT = process.argv[2], FROM = Date.parse('2025-12-15T00:00:00Z'), TO = Date.parse('2026-12-14T00:00:00Z');
const MIN_VOL = Number(arg('min-volume', '500')), MIN_DAYS = 50, DAY = 86_400_000;
const GAMMA = 'https://gamma-api.polymarket.com', DATA = 'https://data-api.polymarket.com';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJson(url, tries = 5) {
  for (let i = 0; ; i++) {
    try { const res = await fetch(url, { signal: AbortSignal.timeout(45_000), headers: { 'user-agent': 'research-client' } }); if (!res.ok) throw new Error(`${res.status}`); return await res.json(); }
    catch (e) { if (i >= tries - 1) throw e; await sleep(500 * 2 ** i); }
  }
}
function pool(n) { let a = 0; const q = []; const next = () => { if (a < n && q.length) { a++; q.shift()(); } }; return fn => new Promise((res, rej) => { q.push(() => fn().then(res, rej).finally(() => { a--; next(); })); next(); }); }
function pacer(perSec) { let nextAt = 0; return async () => { const now = Date.now(); const at = Math.max(now, nextAt); nextAt = at + 1000 / perSec; if (at > now) await sleep(at - now); }; }
const parseMs = v => { const s = String(v ?? ''); return Date.parse(s.includes('T') ? s : s.replace(' ', 'T').replace(/\+00$/, 'Z')); };
const arr = v => { try { return Array.isArray(v) ? v : JSON.parse(v ?? '[]'); } catch { return []; } };
const TAGS = [
  [/^(sports|nfl|nba|mlb|nhl|soccer|esports|tennis|golf|f1|formula 1|ufc|cricket)$/i, 'sports'],
  [/^(crypto|crypto prices|bitcoin|ethereum|token launch|airdrops)$/i, 'crypto'],
  [/^(geopolitics|middle east|ukraine|iran|israel|foreign policy)$/i, 'geopolitics'],
  [/^(weather|climate)$/i, 'weather'], [/^(mentions|mention markets)$/i, 'mentions'],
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
// status: 'scored' (author would keep it) or the reason the author's toRow drops it.
function toRow(raw) {
  if (raw.sportsMarketType || raw.gameStartTime || raw.gameId || raw.events?.[0]?.gameId) return;
  const outcomes = arr(raw.outcomes), prices = arr(raw.outcomePrices).map(Number), tokens = arr(raw.clobTokenIds);
  if (outcomes.length !== 2 || tokens.length !== 2) return;
  const yi = outcomes.findIndex(o => /^yes$/i.test(o)); if (yi < 0) return;
  const y = prices[yi], uma = String(raw.umaResolutionStatus ?? '').toLowerCase();
  let payoutYes, status = 'scored';
  if (!raw.closed) status = 'open';
  else { payoutYes = y >= 0.99 ? 1 : y <= 0.01 ? 0 : Math.abs(y - 0.5) < 1e-9 && uma === 'resolved' ? 0.5 : undefined; if (payoutYes === undefined) status = 'closed-no-payout'; }
  const startMs = parseMs(raw.startDate ?? raw.createdAt), endMs = parseMs(raw.endDate), closedMs = parseMs(raw.closedTime);
  if (![startMs, endMs].every(Number.isFinite)) return;
  if (status !== 'open' && !Number.isFinite(closedMs)) status = 'closed-no-time';
  return {
    id: raw.conditionId, event: String(raw.events?.[0]?.id ?? raw.conditionId), eventTitle: raw.events?.[0]?.title ?? '', slug: raw.slug,
    q: raw.question, cat: category(raw), tags: (raw.tags ?? []).map(t => t.label), negRisk: Boolean(raw.negRisk),
    feeRate: raw.feesEnabled === false ? 0 : Number(raw.feeSchedule?.rate ?? NaN), startMs, endMs, closedMs: Number.isFinite(closedMs) ? closedMs : null,
    payoutYes, status, uma, lastYes: y, bestBid: raw.bestBid ?? null, bestAsk: raw.bestAsk ?? null,
    vol: Number(raw.volumeNum ?? raw.volume ?? 0) || 0, yesToken: tokens[yi], noToken: tokens[1 - yi],
  };
}
async function listWindow(a, b, closed) {
  const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const base = `${GAMMA}/markets/keyset?closed=${closed}&limit=100&include_tag=true&end_date_min=${iso(a)}&end_date_max=${iso(b - 1000)}&volume_num_min=${MIN_VOL}`;
  const rows = []; let cursor = '';
  for (;;) {
    const res = await getJson(cursor ? `${base}&after_cursor=${encodeURIComponent(cursor)}` : base);
    const page = res.markets ?? [];
    for (const raw of page) { const r = toRow(raw); if (r) rows.push(r); }
    if (page.length < 100 || !res.next_cursor || res.next_cursor === cursor) return rows;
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
const gate = pool(16), byId = new Map(); let done = 0; const jobs = [];
for (let t = FROM; t < TO; t += 3 * DAY) for (const closed of [true, false]) jobs.push([t, Math.min(TO, t + 3 * DAY), closed]);
await Promise.all(jobs.map(([a, b, c]) => gate(async () => {
  for (const m of await listWindow(a, b, c)) if (m.endMs - m.startMs >= MIN_DAYS * DAY && !m.negRisk && m.cat !== 'sports') byId.set(m.id, m);
  if (++done % 40 === 0) console.error(`listing ${done}/${jobs.length}, ${byId.size} standalone non-sports`);
})));
const sample = [...byId.values()]; const count = {}; for (const r of sample) count[r.status] = (count[r.status] ?? 0) + 1;
console.error(`standalone non-sports, life ≥ ${MIN_DAYS} d, volume ≥ $${MIN_VOL}: ${sample.length}`, count);
const out = createWriteStream(OUT), hg = pool(12), pace = pacer(18); let n = 0, empty = 0, failed = 0;
out.write(JSON.stringify({ meta: { fromMs: FROM, toMs: TO, minVolume: MIN_VOL, count, fetchedAt: new Date().toISOString() } }) + '\n');
await Promise.all(sample.map(r => hg(async () => {
  await pace();
  try { const tape = await history(r.yesToken); if (!tape.length) empty++; out.write(JSON.stringify({ ...r, tape }) + '\n'); } catch { failed++; }
  if (++n % 1000 === 0) console.error(`history ${n}/${sample.length} (empty ${empty}, failed ${failed})`);
})));
out.end(); console.error(`done: ${n}, empty ${empty}, failed ${failed}`);
