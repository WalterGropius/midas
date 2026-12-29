// Why this exists: `npm run backtest -- premium` enters at a 12-hour midpoint,
// which nobody could buy. The adversarial review (e1-review-2026-12-21) asked
// for the price takers really paid. This re-scores the same entries at the
// size-weighted NO price of taker trades in the 24 h after each entry, and
// splits by what had traded BEFORE it. Secondary: it decides nothing.
//
//   npm run backtest -- premium … --json entries.json --dry
//   node scripts/strategy/e1-review/fetch-trades.mjs ids.json trades.jsonl
//   node scripts/strategy/premium-paid.mjs entries.json --ids ids.json      # writes the id list for the line above
//   node scripts/strategy/premium-paid.mjs entries.json --trades trades.jsonl
//
// A taker who buys NO, or sells YES into the bid, ends up long NO: both count,
// the second at 1 − price.
import { readFileSync, writeFileSync } from 'node:fs';
const arg = k => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const { entries } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (arg('ids')) {
  writeFileSync(arg('ids'), JSON.stringify(entries.map(e => ({ id: e.market, yesToken: e.yesTokenId }))));
  process.exit(0);
}
const DAY = 86_400;
const tapes = new Map(readFileSync(arg('trades'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(t => [t.id, t]));
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function boot(rows, f) {
  if (!rows.length) return 'n = 0';
  const by = new Map(); for (const r of rows) { const c = by.get(r.event) ?? { s: 0, n: 0 }; c.s += f(r); c.n++; by.set(r.event, c); }
  const cs = [...by.values()], rand = rng(42), xs = [];
  for (let b = 0; b < 2000; b++) { let s = 0, n = 0; for (let i = 0; i < cs.length; i++) { const c = cs[Math.floor(rand() * cs.length)]; s += c.s; n += c.n; } xs.push(s / n); }
  xs.sort((a, b) => a - b); const p = v => (v * 100).toFixed(2);
  return `${String(rows.length).padStart(4)} / ${String(cs.length).padStart(4)}   ${p(rows.reduce((s, r) => s + f(r), 0) / rows.length)} [${p(xs[50])}, ${p(xs[1950])}]`;
}
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const all = []; let cut = 0, missing = 0;
for (const e of entries) {
  const t = tapes.get(e.market);
  if (!t) { missing++; continue; }
  // a tape longer than the page limit lacks its oldest trades, which are the ones around the entry
  if (!t.complete) { cut++; continue; }
  const at = e.tMs / 1000; let shares = 0, usd = 0, before = 0;
  for (const [ts, isYes, isBuy, price, size] of t.trades) {
    if (ts <= at) before += price * size;
    else if (ts <= at + DAY && isYes !== isBuy) { shares += size; usd += size * (isYes ? 1 - price : price); }
  }
  all.push({ ...e, before, paid: shares > 0 ? usd / shares : undefined });
}
const bought = all.filter(r => r.paid !== undefined);
const mid = r => r.mid - r.payoutYes - r.feeRate * r.mid * (1 - r.mid) - 0.01;
const paid = r => 1 - r.payoutYes - r.paid - r.feeRate * r.paid * (1 - r.paid);
console.log(`${entries.length} entries; ${all.length} with a whole tape, ${cut} cut off, ${missing} not fetched; ${bought.length} saw a taker go long NO within 24 h`);
console.log('                                          markets / events   points [95%]');
console.log('net 1¢ at the midpoint, all              ', boot(all, mid));
console.log('net 1¢ at the midpoint, those bought     ', boot(bought, mid));
console.log('net at the NO price paid                 ', boot(bought, paid));
console.log('  … and ≥ $1K traded before the entry    ', boot(bought.filter(r => r.before >= 1000), paid));
const prem = bought.map(r => r.paid - (1 - r.mid));
console.log(`NO paid − (1 − mid): median ${(100 * q(prem, 0.5)).toFixed(2)}¢, p75 ${(100 * q(prem, 0.75)).toFixed(2)}¢, p90 ${(100 * q(prem, 0.9)).toFixed(2)}¢; traded before entry: median $${q(all.map(r => r.before), 0.5).toFixed(0)}`);
