// Re-check of the carry backtest (P06) from a per-entry dump of its own sample.
// Usage: node scripts/skeptic/carry-recheck.mjs <entries.json>
// The dump is written by the P06 code itself (listResolved → sampleEvents →
// withTapes → firstInBand / firstScreened); nothing here refetches or re-prices.
import fs from 'node:fs';
const d = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function boot(rows, B = 4000) { // rows: {c, v}; whole clusters resampled
  const by = new Map(); for (const r of rows) { const c = by.get(r.c) ?? { s: 0, n: 0 }; c.s += r.v; c.n++; by.set(r.c, c); }
  const cs = [...by.values()], n = rows.length; if (!n) return { n: 0 };
  const mean = cs.reduce((s, c) => s + c.s, 0) / n, r = rng(42), ms = [];
  for (let b = 0; b < B; b++) { let s = 0, m = 0; for (let i = 0; i < cs.length; i++) { const c = cs[Math.floor(r() * cs.length)]; s += c.s; m += c.n; } ms.push(s / m); }
  ms.sort((a, b) => a - b); return { n, clusters: cs.length, mean, low: ms[Math.floor(0.025 * B)], high: ms[Math.floor(0.975 * B)] };
}
const pts = x => (x >= 0 ? '+' : '') + (100 * x).toFixed(2);
const show = (label, rows, extra = '') => { const b = boot(rows); console.log(`${label.padEnd(58)} n=${String(b.n).padStart(5)} events=${String(b.clusters ?? 0).padStart(4)}  ${b.n ? `${pts(b.mean)} [${pts(b.low)}, ${pts(b.high)}]` : 'no data'} ${extra}`); return b; };
const cost = (ask, fee) => ask + fee * ask * (1 - ask);
const E = d.out.filter(m => m.e), ns = E.filter(m => !m.sports && m.category !== 'sports');
console.log(`universe: listed ${d.seen}, eligible ${d.eligible}, sampled ${d.sampled}, no history ${d.noHistory}, failed ${d.failed}, replayed ${d.out.length}`);
console.log('\nA. edge = payout − price paid, points; 95% interval resampled by event');
show('A1 as published: non-sports, first time in band', ns.map(m => ({ c: m.event, v: m.e.payout - m.e.ask })), `losses ${ns.filter(m => m.e.payout < 1 - 1e-9).length}`);
const frac = ns.filter(m => m.e.payout > 1e-9 && m.e.payout < 1 - 1e-9);
show('A2 without fractional (split) payouts', ns.filter(m => !frac.includes(m)).map(m => ({ c: m.event, v: m.e.payout - m.e.ask })), `(${frac.length} split payouts removed)`);
const evMeans = new Map(); for (const m of ns) { const x = evMeans.get(m.event) ?? []; x.push(m.e.payout - m.e.ask); evMeans.set(m.event, x); }
show('A3 each event weighted once (mean of its markets)', [...evMeans].map(([c, xs]) => ({ c, v: xs.reduce((s, x) => s + x, 0) / xs.length })));
for (const hs of [0.005, 0.01]) show(`A4 half-spread ${100 * hs}¢ instead of 0.25¢ (same entries)`, ns.map(m => ({ c: m.event, v: m.e.payout - Math.min(0.999, m.e.mid + hs) })));
show('A5 entry ≥ 24 h before the market closed', ns.filter(m => m.e.daysHeld >= 1).map(m => ({ c: m.event, v: m.e.payout - m.e.ask })));
show('A6 entry < 24 h before the market closed', ns.filter(m => m.e.daysHeld < 1).map(m => ({ c: m.event, v: m.e.payout - m.e.ask })));
show('A7 YES favourites', ns.filter(m => m.e.outcome === 'YES').map(m => ({ c: m.event, v: m.e.payout - m.e.ask })));
show('A8 NO favourites', ns.filter(m => m.e.outcome === 'NO').map(m => ({ c: m.event, v: m.e.payout - m.e.ask })));
console.log('\nB. what carry would trade: the live screen, one position per event (earliest), return on stake after the taker fee, %');
const one = (ms, key) => { const f = new Map(); for (const m of ms) { const h = f.get(m.event); if (!h || m[key].tMs < h[key].tMs) f.set(m.event, m); } return [...f.values()]; };
const ret = (e, fee) => (e.payout - cost(e.ask, fee)) / cost(e.ask, fee);
const S = one(d.out.filter(m => m.s), 's');
show('B1 at the fees charged then', S.map(m => ({ c: m.event, v: ret(m.s, m.feeRate) })), `losses ${S.filter(m => m.s.payout < 1 - 1e-9).length}, with a fee ${S.filter(m => m.feeRate > 0).length}`);
const fees = new Map(d.fees); const SN = one(d.out.filter(m => m.sNow), 'sNow');
show("B2 at each category's fee now", SN.map(m => ({ c: m.event, v: ret(m.sNow, fees.get(m.category) ?? m.feeRate) })), `losses ${SN.filter(m => m.sNow.payout < 1 - 1e-9).length}`);
const P = one(ns, 'e');
show('B3 screen without its fee-free rule: one per event, fee paid', P.map(m => ({ c: m.event, v: ret(m.e, m.feeRate) })), `losses ${P.filter(m => m.e.payout < 1 - 1e-9).length}`);
show('B4 same, at fees now', P.map(m => ({ c: m.event, v: ret(m.e, fees.get(m.category) ?? m.feeRate) })));
console.log('\nC. data checks');
console.log('payoutYes values:', JSON.stringify(Object.fromEntries([...d.out.reduce((m, x) => m.set(String(x.payoutYes), (m.get(String(x.payoutYes)) ?? 0) + 1), new Map())])));
console.log('entries after the published end date:', E.filter(m => m.e.tMs > m.endMs).length, '| entries at or after close:', E.filter(m => m.e.tMs >= m.closedMs).length, '| markets with < 3 history points:', d.out.filter(m => m.points < 3).length);
console.log('fee-charging share of non-sports entries:', (ns.filter(m => m.feeRate > 0).length / ns.length).toFixed(3), '| fee rates now by category:', JSON.stringify(d.fees));
const losers = ns.filter(m => m.e.payout < 1 - 1e-9).sort((a, b) => b.vol - a.vol).slice(0, 8);
for (const m of losers) console.log('  loss:', m.category.padEnd(10), m.e.outcome, m.e.ask.toFixed(3), 'payout', m.e.payout, 'held', m.e.daysHeld.toFixed(1) + 'd', '|', String(m.q).slice(0, 70));
