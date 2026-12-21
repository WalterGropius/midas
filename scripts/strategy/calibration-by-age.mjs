// Why this exists: carry (P06) asked "are 95–99¢ favourites underpriced?" and
// got a null. This asks the two remaining calibration questions that a slow
// taker could trade, on the same kind of sample, with rules fixed before the
// data was looked at (written 2026-12-21, before the first run):
//
//   H-compress  prices are compressed toward 50¢ (Walker 2026: slope 1.11;
//               Le 2026: politics underconfident) → buying the FAVOURITE side
//               in the mid-range earns: outcome − p > 0 for p ≥ 0.5 and
//               p − outcome > 0 for p < 0.5.
//   H-yes       YES is overpriced everywhere (Bartlett & O'Hara 2026 on
//               Kalshi) → buying NO earns: p − outcome > 0 at every price.
//   They disagree for p > 0.5, so one run separates them.
//
// Entry (point-in-time): the first 12-hour midpoint at least 48 h after the
// market opened, provided it is ≥ 72 h before the published end date and the
// market had not closed. Nothing about the outcome or the closing time picks
// the entry. Held to resolution. One observation per market; intervals are 95%
// by resampling whole events (2,000 draws, fixed seed).
// Net return per share = gross − taker fee rate·p(1−p) at the market's own
// rate − an assumed half-spread (default 1¢; history holds midpoints only, so
// the real spread and depth CANNOT be reconstructed — a pass here earns a
// shadow test, never a trade).
// Verdict rule: "edge" only if the net interval excludes zero in the pooled
// non-sports row. Category rows are exploratory (10 rows → expect ~0.5 false
// positives at 95%).
//
// Usage: node scripts/strategy/calibration-by-age.mjs sample.jsonl [--half-spread 0.01] [--age-h 48]
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const HALF = Number(arg('half-spread', '0.01')), AGE = Number(arg('age-h', '48')) * 3_600_000, LEAD = 72 * 3_600_000;

let meta; const obs = []; const dropped = { short: 0, noEntry: 0, extreme: 0 };
for await (const line of createInterface({ input: createReadStream(process.argv[2]) })) {
  if (!line) continue; const r = JSON.parse(line);
  if (r.meta) { meta = r.meta; continue; }
  if (r.endMs - r.startMs < AGE + LEAD) { dropped.short++; continue; }
  const pt = r.tape.find(([t]) => t >= r.startMs + AGE);
  if (!pt || pt[0] > r.endMs - LEAD || pt[0] >= r.closedMs - 43_200_000) { dropped.noEntry++; continue; }
  const p = pt[1];
  if (!(p >= 0.02 && p <= 0.98)) { dropped.extreme++; continue; }
  const rate = Number.isFinite(r.feeRate) ? r.feeRate : 0.05; // unknown → the highest published rate
  obs.push({ event: r.event, cat: r.cat, p, y: r.payoutYes, rate, vol: r.vol, days: (r.closedMs - pt[0]) / 86_400_000, negRisk: r.negRisk });
}

function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function boot(rows, f, draws = 2000) {
  const by = new Map(); for (const r of rows) by.set(r.event, [...(by.get(r.event) ?? []), r]);
  const cl = [...by.values()].map(rs => ({ s: rs.reduce((a, r) => a + f(r), 0), n: rs.length }));
  const n = rows.length; if (!n) return { n: 0, events: 0 };
  const mean = cl.reduce((a, c) => a + c.s, 0) / n;
  const rand = rng(42), xs = [];
  for (let d = 0; d < draws; d++) { let s = 0, m = 0; for (let i = 0; i < cl.length; i++) { const c = cl[(rand() * cl.length) | 0]; s += c.s; m += c.n; } xs.push(s / m); }
  xs.sort((a, b) => a - b);
  return { n, events: cl.length, mean, low: xs[Math.floor(0.025 * draws)], high: xs[Math.floor(0.975 * draws)] };
}
const pts = v => (v * 100).toFixed(2).padStart(6);
const row = (label, rows, f) => { const b = boot(rows, f); return b.n ? `${label.padEnd(34)} ${String(b.n).padStart(5)} / ${String(b.events).padStart(4)}   ${pts(b.mean)} [${pts(b.low)}, ${pts(b.high)}]` : `${label.padEnd(34)}     0`; };

const fee = r => r.rate * r.p * (1 - r.p);
const yesGap = r => r.y - r.p;                                   // > 0: YES underpriced
const favGross = r => (r.p >= 0.5 ? r.y - r.p : r.p - r.y);      // buy the favourite side
const favNet = r => favGross(r) - fee(r) - HALF;
const noGross = r => r.p - r.y;                                  // buy NO
const noNet = r => noGross(r) - fee(r) - HALF;

console.log(JSON.stringify({ meta, usable: obs.length, dropped, halfSpread: HALF, ageHours: AGE / 3.6e6 }));
const ns = obs.filter(o => o.cat !== 'sports');
console.log('\n1. Calibration: outcome − price, points (YES underpriced if > 0)       markets / events   mean [95%]');
for (const [a, b] of [[0.02, 0.1], [0.1, 0.2], [0.2, 0.35], [0.35, 0.5], [0.5, 0.65], [0.65, 0.8], [0.8, 0.9], [0.9, 0.981]])
  console.log(row(`  non-sports ${a.toFixed(2)}–${b.toFixed(2)}`, ns.filter(o => o.p >= a && o.p < b), yesGap));
const mid = ns.filter(o => o.p >= 0.1 && o.p <= 0.9), hi = mid.filter(o => o.p >= 0.5), lo = mid.filter(o => o.p < 0.5);
console.log('\n2. Pre-registered rules, non-sports, price 10–90¢ (points of $1 per share)');
console.log(row('  H-compress buy favourite, gross', mid, favGross));
console.log(row('  H-compress buy favourite, NET', mid, favNet));
console.log(row('  H-yes buy NO, gross', mid, noGross));
console.log(row('  H-yes buy NO, NET', mid, noNet));
console.log(row('  split: p ≥ 0.5, outcome − p', hi, yesGap));
console.log(row('  split: p < 0.5, p − outcome', lo, noGross));
console.log('\n3. Exploratory, by category (price 10–90¢): buy-favourite NET | buy-NO NET');
for (const c of [...new Set(obs.map(o => o.cat))].sort()) { const rs = obs.filter(o => o.cat === c && o.p >= 0.1 && o.p <= 0.9); if (rs.length >= 30) { console.log(row(`  ${c} fav`, rs, favNet)); console.log(row(`  ${c} NO`, rs, noNet)); } }
console.log('\n4. Exploratory, by final volume (non-sports, 10–90¢), buy-favourite gross');
for (const [a, b] of [[0, 5e3], [5e3, 5e4], [5e4, 1e12]]) console.log(row(`  $${a}–${b}`, mid.filter(o => o.vol >= a && o.vol < b), favGross));
console.log('\n5. Exploratory, by days held (non-sports, 10–90¢), buy-favourite gross | buy-NO gross');
for (const [a, b] of [[0, 14], [14, 45], [45, 1e9]]) { const rs = mid.filter(o => o.days >= a && o.days < b); console.log(row(`  ${a}–${b} d fav`, rs, favGross)); console.log(row(`  ${a}–${b} d NO`, rs, noGross)); }
console.log('\n6. Exploratory, neg-risk vs standalone (non-sports, 10–90¢), buy-NO gross');
console.log(row('  neg-risk outcome', mid.filter(o => o.negRisk), noGross)); console.log(row('  standalone', mid.filter(o => !o.negRisk), noGross));
