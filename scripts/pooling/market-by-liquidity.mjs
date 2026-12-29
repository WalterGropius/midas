// Part C of PREREGISTRATION.md: how good is the price itself, by how much had
// been traded when it was read? Bounds what a formula can gain from the price
// alone; it says nothing about what a forecaster adds.
//
// Usage: node scripts/strategy/fetch-resolved.mjs sample.jsonl --from 2026-08-01 --to 2026-12-14 --min-volume 1000 --min-days 6 --every 3 --max 6000
//        NODE_USE_ENV_PROXY=1 node scripts/pooling/market-by-liquidity.mjs sample.jsonl [cases.jsonl]
import { createWriteStream, readFileSync } from 'node:fs';
import { tradesUrl } from '../strategy/e1-review/trades-url.mjs';

const H = 3_600_000;
const START = Date.now();
const MAX_PAGES = 20;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fnv(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return h >>> 0; }
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

async function getJson(url) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(45_000), headers: { 'user-agent': 'research-client' } });
      if (!res.ok) throw new Error(String(res.status));
      return await res.json();
    } catch (e) {
      if (i >= 4) throw e;
      await sleep(500 * 2 ** i);
    }
  }
}

// ── one market per event, one moment per market
const dropped = { noMoment: 0, extreme: 0, tapeFailed: 0 };
const byEvent = new Map();
for (const line of readFileSync(process.argv[2], 'utf8').split('\n')) {
  if (!line) continue;
  const r = JSON.parse(line);
  if (r.meta) { console.log(JSON.stringify(r.meta)); continue; }
  const pt = r.tape.find(([t]) => t >= r.startMs + 48 * H);
  if (!pt || pt[0] > r.endMs - 72 * H || pt[0] >= r.closedMs - 12 * H) { dropped.noMoment++; continue; }
  if (!(pt[1] >= 0.02 && pt[1] <= 0.98)) { dropped.extreme++; continue; }
  const old = byEvent.get(r.event);
  if (!old || fnv(r.id) < fnv(old.id)) byEvent.set(r.event, { id: r.id, cat: r.cat, atMs: pt[0], p: pt[1], y: r.payoutYes, days: (r.endMs - pt[0]) / (24 * H) });
}
const cases = [...byEvent.values()];

// ── USD traded before the moment (the tape runs newest first)
let nextAt = 0;
async function pace() { const at = Math.max(Date.now(), nextAt); nextAt = at + 1000 / 15; await sleep(at - Date.now()); }
async function tradedBefore(c) {
  let usd = 0, cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    await pace();
    const res = await getJson(tradesUrl(c.id, cursor, START));
    for (const t of res.data ?? []) if (t.timestamp * 1000 < c.atMs) usd += t.size * t.price;
    if (!res.pagination?.has_more || !res.pagination.next_cursor) return usd;
    cursor = res.pagination.next_cursor;
  }
  return usd > 0 ? usd : Infinity;
}
let next = 0;
await Promise.all(Array.from({ length: 10 }, async () => {
  while (next < cases.length) {
    const c = cases[next++];
    try { c.usd = await tradedBefore(c); } catch { dropped.tapeFailed++; }
    if (next % 200 === 0) console.error(`${next}/${cases.length}`);
  }
}));
const usable = cases.filter(c => c.usd !== undefined);
if (process.argv[3]) { const out = createWriteStream(process.argv[3]); for (const c of usable) out.write(JSON.stringify(c) + '\n'); out.end(); }

// ── Brier and recalibration slope
const logit = p => Math.log(p / (1 - p)), sigmoid = x => 1 / (1 + Math.exp(-x));
function slope(rows) {
  let a = 1;
  for (let i = 0; i < 50; i++) {
    let g = 0, h = 0;
    for (const r of rows) { const x = logit(r.p), q = sigmoid(a * x); g += (q - r.y) * x; h += q * (1 - q) * x * x; }
    const d = g / Math.max(h, 1e-9); a = Math.min(10, Math.max(-5, a - d));
    if (Math.abs(d) < 1e-9) break;
  }
  return a;
}
const mean = (rows, f) => rows.reduce((s, r) => s + f(r), 0) / rows.length;
function boot(rows, f) {
  const rand = rng(42), xs = [];
  for (let b = 0; b < 2000; b++) xs.push(f(Array.from(rows, () => rows[(rand() * rows.length) | 0])));
  xs.sort((a, b) => a - b);
  return [xs[50], xs[1949]];
}
console.log(JSON.stringify({ events: usable.length, dropped }));
console.log('| Traded before the moment | Events | YES rate | Mean price | Brier of the price [95%] | Slope [95%] |\n|---|---|---|---|---|---|');
const row = (name, rows) => {
  if (rows.length < 20) { console.log(`| ${name} | ${rows.length} | – | – | too few | too few |`); return; }
  const brier = rs => mean(rs, r => (r.p - r.y) ** 2), [bl, bh] = boot(rows, brier), [sl, sh] = boot(rows, slope);
  console.log(`| ${name} | ${rows.length} | ${mean(rows, r => r.y).toFixed(3)} | ${mean(rows, r => r.p).toFixed(3)} | ${brier(rows).toFixed(4)} [${bl.toFixed(4)}, ${bh.toFixed(4)}] | ${slope(rows).toFixed(2)} [${sl.toFixed(2)}, ${sh.toFixed(2)}] |`);
};
const LIQ = [['under $1,000', 0, 1e3], ['$1,000–10,000', 1e3, 1e4], ['over $10,000', 1e4, Infinity]];
row('all', usable);
for (const [name, lo, hi] of LIQ) row(name, usable.filter(c => c.usd >= lo && (c.usd < hi || hi === Infinity)));
for (const [name, lo, hi] of LIQ) for (const [t, a, b] of [['3–14 days left', 0, 14], ['14+ days left', 14, Infinity]]) row(`${name}, ${t}`, usable.filter(c => c.usd >= lo && (c.usd < hi || hi === Infinity) && c.days >= a && c.days < b));
row('all, 15–85¢', usable.filter(c => c.p >= 0.15 && c.p <= 0.85));
