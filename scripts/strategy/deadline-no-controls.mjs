// Why this exists: deadline-no.mjs passed its pre-registered rule on fresh
// data. These are the checks run AFTER that result (so: exploratory, they can
// only weaken it) against the ways a midpoint backtest flatters itself:
//   1. what such markets cost to trade today (live bid/ask, not a midpoint)
//   2. the same rule charged the live NO-side cost per volume tier
//   3. later entries (a 2-day-old book is thin), bigger markets, no crypto
//   4. money-weighted return on capital actually locked up
// Usage: node scripts/strategy/deadline-no-controls.mjs fresh.jsonl --exclude explored.jsonl
import { readFileSync } from 'node:fs';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const load = f => readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => !r.meta);
const seen = new Set(arg('exclude') ? load(arg('exclude')).map(r => r.id) : []);
const H = 3_600_000, DAY = 24 * H, rows = load(process.argv[2]).filter(r => !seen.has(r.id) && !r.negRisk && r.cat !== 'sports');
function pick(ageH) {
  const out = [];
  for (const r of rows) {
    const i = r.tape.findIndex(([t]) => t >= r.startMs + ageH * H);
    if (i < 0 || r.tape[i][0] >= r.closedMs - 12 * H) continue;
    const [t, p] = r.tape[i];
    if (!(p >= 0.1 && p <= 0.9) || r.endMs - t < 45 * DAY || new Set(r.tape.slice(0, i + 1).map(x => x[1])).size < 3 || r.vol < 5000) continue;
    const rate = Number.isFinite(r.feeRate) ? r.feeRate : 0.05;
    out.push({ event: r.event, cat: r.cat, p, y: r.payoutYes, vol: r.vol, fee: rate * p * (1 - p), held: Math.max(1, (r.closedMs - t) / DAY), t, q: r.q });
  }
  return out;
}
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function boot(rs, num, den = () => 1, scale = 100) {
  if (!rs.length) return 'n = 0';
  const by = new Map(); for (const r of rs) by.set(r.event, [...(by.get(r.event) ?? []), r]);
  const cl = [...by.values()].map(x => ({ s: x.reduce((a, r) => a + num(r), 0), d: x.reduce((a, r) => a + den(r), 0) }));
  const mean = cl.reduce((a, c) => a + c.s, 0) / cl.reduce((a, c) => a + c.d, 0), rand = rng(42), xs = [];
  for (let k = 0; k < 2000; k++) { let s = 0, d = 0; for (let i = 0; i < cl.length; i++) { const c = cl[(rand() * cl.length) | 0]; s += c.s; d += c.d; } xs.push(s / d); }
  xs.sort((a, b) => a - b); const x = v => (v * scale).toFixed(2);
  return `${String(rs.length).padStart(4)} / ${String(cl.length).padStart(4)}   ${x(mean)} [${x(xs[50])}, ${x(xs[1950])}]`;
}
// 1. live cost of the NO side on comparable open markets
const live = []; const seenIds = new Set();
for (const order of ['volume24hr&ascending=false', 'liquidity&ascending=false', 'volume&ascending=false', 'startDate&ascending=false']) for (let p = 0; p < 20; p++) {
  let page; try { const r = await fetch(`https://gamma-api.polymarket.com/markets?closed=false&active=true&limit=100&offset=${p * 100}&order=${order}`, { signal: AbortSignal.timeout(45_000), headers: { 'user-agent': 'research-client' } }); if (!r.ok) break; page = await r.json(); } catch { break; }
  for (const m of page) {
    if (seenIds.has(m.id)) continue; seenIds.add(m.id);
    if (m.negRisk || m.sportsMarketType || m.gameStartTime || /sports/.test(String(m.feeType ?? ''))) continue;
    const bid = Number(m.bestBid), ask = Number(m.bestAsk), mid = (bid + ask) / 2, vol = Number(m.volumeNum ?? 0);
    if (!(ask > bid) || !(mid >= 0.1 && mid <= 0.9) || Date.parse(m.endDate) - Date.now() < 45 * DAY || vol < 5000) continue;
    live.push({ half: (ask - bid) / 2, vol, mid });
  }
  if (page.length < 100) break;
}
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const TIERS = [[5e3, 5e4], [5e4, 5e5], [5e5, 1e13]]; const cost = [];
console.log(`1. Live half-spread, open standalone non-sports markets, mid 10–90¢, ≥45 d to end, volume so far ≥ $5K (${new Date().toISOString()}): n = ${live.length}`);
for (const [a, b] of TIERS) { const h = live.filter(l => l.vol >= a && l.vol < b).map(l => l.half); cost.push({ a, b, med: q(h, 0.5), p75: q(h, 0.75) }); console.log(`   $${a}–${b}: n ${h.length}, median ${(q(h, 0.5) * 100).toFixed(1)}¢, p75 ${(q(h, 0.75) * 100).toFixed(1)}¢, p90 ${(q(h, 0.9) * 100).toFixed(1)}¢`); }
const base = pick(48);
const net = h => r => r.p - r.y - r.fee - h, tierCost = (r, k) => cost.find(c => r.vol >= c.a && r.vol < c.b)?.[k] ?? 0.05;
console.log('\n2. Rule at 48 h, charged the live cost of its FINAL-volume tier (a market 2 days old is thinner than that)   markets / events   points');
console.log('   at tier median half-spread', boot(base, r => net(tierCost(r, 'med'))(r)));
console.log('   at tier p75 half-spread   ', boot(base, r => net(tierCost(r, 'p75'))(r)));
console.log('   break-even half-spread: gross', boot(base, r => r.p - r.y - r.fee));
console.log('\n3. Variations (net of fee and 1¢)');
for (const [a, b] of TIERS) console.log(`   final volume $${a}–${b}`.padEnd(38), boot(base.filter(r => r.vol >= a && r.vol < b), net(0.01)));
for (const age of [168, 336, 720]) console.log(`   entry at age ${age / 24} d`.padEnd(38), boot(pick(age), net(0.01)));
console.log('   without crypto'.padEnd(38), boot(base.filter(r => r.cat !== 'crypto'), net(0.01)));
console.log('   YES mid 10–30¢'.padEnd(38), boot(base.filter(r => r.p < 0.3), net(0.01)));
console.log('   YES mid 30–60¢'.padEnd(38), boot(base.filter(r => r.p >= 0.3 && r.p < 0.6), net(0.01)));
console.log('   YES mid 60–90¢'.padEnd(38), boot(base.filter(r => r.p >= 0.6), net(0.01)));
for (const y of [2025, 2026]) for (const h of [0, 1]) { const rs = base.filter(r => new Date(r.t).getUTCFullYear() === y && (new Date(r.t).getUTCMonth() >= 6 ? 1 : 0) === h); if (rs.length > 30) console.log(`   entered ${y} H${h + 1}`.padEnd(38), boot(rs, net(0.01))); }
console.log('\n4. Money-weighted (equal shares per market): net profit ÷ dollars staked on NO, and per dollar-year locked');
console.log('   return on stake, %          ', boot(base, net(0.01), r => 1 - r.p + 0.01 + r.fee));
console.log('   per dollar-year locked, %   ', boot(base, net(0.01), r => (1 - r.p + 0.01 + r.fee) * r.held / 365));
console.log('   one market per event (first), net 1¢', boot([...new Map([...base].sort((a, b) => b.t - a.t).map(r => [r.event, r])).values()], net(0.01)));
const losses = base.filter(r => r.y === 1), wins = base.filter(r => r.y === 0);
console.log(`   losers: ${losses.length} (median held ${q(losses.map(r => r.held), 0.5).toFixed(0)} d); winners: ${wins.length} (median held ${q(wins.map(r => r.held), 0.5).toFixed(0)} d)`);
const mo = new Map(); for (const r of base) { const k = new Date(r.t).toISOString().slice(0, 7); const m = mo.get(k) ?? { s: 0, n: 0 }; m.s += net(0.01)(r); m.n++; mo.set(k, m); }
console.log('   by entry month (net pts, n):', [...mo].sort().map(([k, m]) => `${k}: ${(m.s / m.n * 100).toFixed(1)} (${m.n})`).join(' | '));
