// Why this exists: runs the attacks fixed in PREREGISTRATION.md against the E1
// claim (buy NO in long-dated standalone markets). Pure arithmetic over the
// files fetch.mjs and fetch-trades.mjs wrote; prints the tables the review
// quotes. Nothing here places, sizes or gates an order.
// Usage: node scripts/strategy/e1-review/analyze.mjs e1.jsonl [--trades trades.jsonl] [--emit-ids ids.json --n 500]
import { readFileSync, writeFileSync } from 'node:fs';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const load = f => readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => !r.meta);
const H = 3_600_000, DAY = 24 * H, all = load(process.argv[2]);
function fnv(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return h >>> 0; }
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const iv = s => s.slice(s.indexOf('[')), x = v => (v * 100).toFixed(2), pad = (s, n) => String(s).padEnd(n);
function boot(rows, f, key = r => r.event) {
  if (!rows.length) return 'n = 0';
  const by = new Map(); for (const r of rows) { const k = key(r); by.set(k, [...(by.get(k) ?? []), r]); }
  const cl = [...by.values()].map(rs => ({ s: rs.reduce((a, r) => a + f(r), 0), n: rs.length }));
  const mean = cl.reduce((a, c) => a + c.s, 0) / rows.length, rand = rng(42), xs = [];
  for (let d = 0; d < 2000; d++) { let s = 0, m = 0; for (let k = 0; k < cl.length; k++) { const c = cl[(rand() * cl.length) | 0]; s += c.s; m += c.n; } xs.push(s / m); }
  xs.sort((a, b) => a - b);
  return `${String(rows.length).padStart(5)} / ${String(cl.length).padStart(4)}   ${x(mean)} [${x(xs[50])}, ${x(xs[1950])}]`;
}
// Theme (A6b): first tag that is neither a category word nor a housekeeping
// label; else the title with digits, dates and month names removed.
const GENERIC = /^(all|sports|crypto|crypto prices|bitcoin|ethereum|geopolitics|weather|climate|mentions|mention markets|economy|economic policy|economics|finance|business|stocks|politics|elections|global elections|world elections|us election|tech|ai|science|culture|pop culture|world|recurring|breaking news|hide from new|trending|new|featured|daily|weekly|monthly|macro indicators|world affairs|us politics|u\.s\. politics|news|games|earn 4%|rewards.*|.*\bprices?\b|20\d\d.*|parent for derivative|pre-market|multi strikes|hit price|up or down)$/i;
const MONTHS = /\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(tember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/gi;
const theme = r => { const t = (r.tags ?? []).map(s => String(s).trim()).find(s => s && !GENERIC.test(s)); return (t ?? (r.eventTitle || r.q).replace(MONTHS, '').replace(/[\d$,.%?]+/g, '').replace(/\s+/g, ' ').trim()).toLowerCase(); };
// The author's rule. `floor` is on FINAL volume; `payout` lets A1 score markets the author could not.
function rule(r, { ageH = 48, floor = 5000, payout } = {}) {
  const i = r.tape.findIndex(([t]) => t >= r.startMs + ageH * H);
  if (i < 0 || r.tape[i][0] >= (r.closedMs ?? Infinity) - 12 * H) return;
  const [t, p] = r.tape[i];
  if (!(p >= 0.1 && p <= 0.9) || r.endMs - t < 45 * DAY || new Set(r.tape.slice(0, i + 1).map(v => v[1])).size < 3 || r.vol < floor) return;
  const y = payout ? payout(r) : r.payoutYes; if (y === undefined) return;
  const rate = Number.isFinite(r.feeRate) ? r.feeRate : 0.05;
  return { id: r.id, event: r.event, theme: theme(r), cat: r.cat, q: r.q, t, p, y, fee: rate * p * (1 - p), vol: r.vol, uma: r.uma, status: r.status, closedMs: r.closedMs ?? r.tape.at(-1)[0], endMs: r.endMs, tape: r.tape, month: new Date(t).toISOString().slice(0, 7) };
}
const net = h => r => r.p - r.y - r.fee - h, N1 = net(0.01);
const scored = all.filter(r => r.status === 'scored' && r.tape.length);
const obs = scored.map(r => rule(r)).filter(Boolean);

if (arg('emit-ids')) { // hash-ordered sample of rule markets (floor $500) for the trade tape
  const pool = scored.map(r => rule(r, { floor: 500 })).filter(Boolean).sort((a, b) => fnv(a.event) - fnv(b.event) || (a.id < b.id ? -1 : 1)).slice(0, Number(arg('n', '500')));
  const tok = new Map(all.map(r => [r.id, r.yesToken]));
  writeFileSync(arg('emit-ids'), JSON.stringify(pool.map(o => ({ id: o.id, yesToken: tok.get(o.id) })))); console.log(`wrote ${pool.length} ids`); process.exit(0);
}

console.log(`fetched: ${all.length} standalone non-sports markets with life ≥ 50 d;`, JSON.stringify(all.reduce((c, r) => (c[r.status] = (c[r.status] ?? 0) + 1, c), {})));
console.log('\n0. BASELINE (author rule, explored ids NOT excluded)        markets / events   net pts at 1¢ [95%]');
console.log('   all                              ', boot(obs, N1));
console.log('   YES rate / mean price            ', (obs.reduce((s, r) => s + r.y, 0) / obs.length).toFixed(3), '/', (obs.reduce((s, r) => s + r.p, 0) / obs.length).toFixed(3));

console.log('\nA1. SURVIVORSHIP — markets with an end date in the window the author could not score');
const un = all.filter(r => r.status !== 'scored' && r.tape.length), last = r => r.tape.at(-1)[1];
const unRule = un.map(r => rule(r, { payout: () => 1 })).filter(Boolean), unLast = un.map(r => rule(r, { payout: last })).filter(Boolean);
console.log('   pass the entry rule:', unRule.length, JSON.stringify(unRule.reduce((c, r) => (c[r.status] = (c[r.status] ?? 0) + 1, c), {})), `= ${(100 * unRule.length / (obs.length + unRule.length)).toFixed(1)}% of the rule population; no price history at all: ${all.filter(r => !r.tape.length).length}`);
console.log('   their last YES price: mean', (unLast.reduce((s, r) => s + r.y, 0) / Math.max(1, unLast.length)).toFixed(3), ' entry price: mean', (unLast.reduce((s, r) => s + r.p, 0) / Math.max(1, unLast.length)).toFixed(3));
console.log('   + unscored at their last price   ', boot([...obs, ...unLast], N1));
console.log('   + unscored as full losses (YES)  ', boot([...obs, ...unRule], N1));

console.log('\nA2. RESOLUTION READING');
console.log('   UMA status of scored rule markets:', JSON.stringify(obs.reduce((c, r) => (c[r.uma || '(none)'] = (c[r.uma || '(none)'] ?? 0) + 1, c), {})), ' 50/50 payouts:', obs.filter(r => r.y === 0.5).length);
console.log('   only uma = resolved, 0/1 payout  ', boot(obs.filter(r => r.uma === 'resolved' && r.y !== 0.5), N1));

console.log('\nA3(i). FINAL-VOLUME FLOOR (look-ahead)                      markets / events   net pts at 1¢');
const lo = scored.map(r => rule(r, { floor: 500 })).filter(Boolean);
for (const [a, b] of [[500, 5000], [500, Infinity], [5000, 50000], [50000, 500000], [500000, Infinity]]) console.log(`   final volume $${a}–${b}`.padEnd(36), boot(lo.filter(r => r.vol >= a && r.vol < b), N1));

console.log('\nA6. DEPENDENCE                                             markets / clusters net pts at 1¢');
console.log('   clustered by event               ', boot(obs, N1));
console.log('   clustered by theme               ', boot(obs, N1, r => r.theme));
console.log('   clustered by entry month         ', boot(obs, N1, r => r.month));
console.log('   clustered by category            ', boot(obs, N1, r => r.cat));
const th = new Map(); for (const r of obs) { const c = th.get(r.theme) ?? { n: 0, s: 0, ev: new Set() }; c.n++; c.s += N1(r); c.ev.add(r.event); th.set(r.theme, c); }
const tot = obs.reduce((s, r) => s + N1(r), 0), top = [...th].sort((a, b) => b[1].s - a[1].s);
console.log(`   themes: ${th.size}; largest by markets: ${[...th].sort((a, b) => b[1].n - a[1].n).slice(0, 8).map(([k, c]) => `${k} (${c.n})`).join(', ')}`);
console.log(`   top 5 themes by profit: ${top.slice(0, 5).map(([k, c]) => `${k} ${(100 * c.s / tot).toFixed(0)}% (n ${c.n}, ${x(c.s / c.n)})`).join('; ')}`);
console.log(`   worst 5 themes: ${top.slice(-5).map(([k, c]) => `${k} (n ${c.n}, ${x(c.s / c.n)})`).join('; ')}`);
const top5 = new Set(top.slice(0, 5).map(t => t[0]));
console.log('   without the top 5 themes (theme) ', boot(obs.filter(r => !top5.has(r.theme)), N1, r => r.theme));
const cats = new Map(); for (const r of obs) cats.set(r.cat, (cats.get(r.cat) ?? 0) + N1(r));
console.log('   profit share by category:', [...cats].sort((a, b) => b[1] - a[1]).map(([k, s]) => `${k} ${(100 * s / tot).toFixed(0)}%`).join(', '));
const mo = new Map(); for (const r of obs) { const c = mo.get(r.month) ?? { n: 0, s: 0 }; c.n++; c.s += N1(r); mo.set(r.month, c); }
console.log('   by entry month:', [...mo].sort().map(([k, c]) => `${k} ${x(c.s / c.n)} (${c.n})`).join(' | '));
// Losses by the month they LAND in (resolution month of YES outcomes): the shape of a bad month.
const lm = new Map(); for (const r of obs) { const k = new Date(r.closedMs).toISOString().slice(0, 7); const c = lm.get(k) ?? { n: 0, s: 0 }; c.n++; c.s += N1(r); lm.set(k, c); }
console.log('   by RESOLUTION month (sum of pts, n):', [...lm].sort().map(([k, c]) => `${k} ${c.s.toFixed(1)} (${c.n})`).join(' | '));

console.log('\nA8. PERIODS SPLIT BY ENTRY DATE (disjoint)                  markets / events   net pts at 1¢');
for (const [a, b] of [['2025-01', '2025-07'], ['2025-07', '2026-01'], ['2026-01', '2026-07'], ['2026-07', '2027-01']]) console.log(`   entered ${a} → ${b}`.padEnd(36), boot(obs.filter(r => r.month >= a && r.month < b), N1), ' theme-clustered:', iv(boot(obs.filter(r => r.month >= a && r.month < b), N1, r => r.theme)));
const qs = new Map(); for (const r of obs) { const d = new Date(r.t), k = `${d.getUTCFullYear()}Q${1 + (d.getUTCMonth() / 3 | 0)}`; qs.set(k, [...(qs.get(k) ?? []), r]); }
for (const [k, rs] of [...qs].sort()) console.log(`   ${k}`.padEnd(36), boot(rs, N1));

// ---- trade tape: volume at entry, the NO ask, depth (A3ii, A4, A5) ----
let HALF = 0.01, askObs = null;
if (arg('trades')) {
  const tr = new Map(readFileSync(arg('trades'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(r => [r.id, r]));
  const med = (a, q = 0.5) => { const s = [...a].sort((u, v) => u - v); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };
  const samp = lo.filter(r => tr.has(r.id)), cut = samp.filter(r => !tr.get(r.id).complete).length, rows = [];
  for (const r of samp) {
    const T = tr.get(r.id); if (!T.complete) continue;
    const t = r.t / 1000, pre = T.trades.filter(v => v[0] <= t), preVol = pre.reduce((s, v) => s + v[3] * v[4], 0);
    const win = d => T.trades.filter(v => v[0] > t && v[0] <= t + d * 86400);
    const noBuy = v => v[1] === 0 && v[2] === 1, yesSell = v => v[1] === 1 && v[2] === 0; // taker bought NO; taker hit the YES bid (NO ask = 1 − price)
    const vw = (ts, px) => { const q = ts.reduce((s, v) => s + v[4], 0); return q ? ts.reduce((s, v) => s + px(v) * v[4], 0) / q : undefined; };
    const paid24 = vw(win(1).filter(noBuy), v => v[3]), paid7 = vw(win(7).filter(noBuy), v => v[3]);
    const wide24 = vw(win(1).filter(v => noBuy(v) || yesSell(v)), v => noBuy(v) ? v[3] : 1 - v[3]);
    const first = win(7).filter(noBuy).sort((u, v) => u[0] - v[0])[0];
    const b12 = T.trades.filter(v => v[0] > t - 43200 && v[0] <= t), tp = vw(b12, v => v[1] ? v[3] : 1 - v[3]);
    const ref = paid24 ?? paid7, depth = ref === undefined ? 0 : win(7).filter(v => noBuy(v) && v[3] <= ref + 0.02).reduce((s, v) => s + v[3] * v[4], 0);
    rows.push({ ...r, preVol, paid24, paid7, wide24, first: first?.[3], firstLagH: first ? (first[0] - t) / 3600 : undefined, midErr: tp === undefined ? undefined : Math.abs(tp - r.p), depth, nTrades: T.trades.length });
  }
  const main = rows.filter(r => r.vol >= 5000);
  console.log(`\nTRADE-TAPE SAMPLE: ${samp.length} rule markets by event hash (final volume ≥ $500), ${cut} tapes cut at the page cap (dropped), ${rows.length} complete; ${main.length} of them have final volume ≥ $5K`);
  console.log('   baseline on the sample (≥ $5K)   ', boot(main, N1));
  console.log('\nA3(ii). VOLUME KNOWN AT ENTRY (USD traded before the entry timestamp)');
  console.log(`   pre-entry volume, final ≥ $5K markets: median $${med(main.map(r => r.preVol)).toFixed(0)}, p25 $${med(main.map(r => r.preVol), 0.25).toFixed(0)}, p75 $${med(main.map(r => r.preVol), 0.75).toFixed(0)}; share with < $1K before entry: ${(100 * main.filter(r => r.preVol < 1000).length / main.length).toFixed(0)}%, zero trades: ${(100 * main.filter(r => r.preVol === 0).length / main.length).toFixed(0)}%`);
  for (const [a, b] of [[0, 1000], [1000, Infinity], [5000, Infinity]]) console.log(`   pre-entry volume $${a}–${b}, any final`.padEnd(46), boot(rows.filter(r => r.preVol >= a && r.preVol < b), N1));
  console.log('\nA4. EXECUTABILITY — what takers paid for NO after the entry timestamp (final ≥ $5K markets)');
  const has24 = main.filter(r => r.paid24 !== undefined), has7 = main.filter(r => r.paid7 !== undefined), prem = r => r.paid24 - (1 - r.p);
  console.log(`   a taker bought NO within 24 h: ${has24.length}/${main.length} (${(100 * has24.length / main.length).toFixed(0)}%); within 7 d: ${has7.length} (${(100 * has7.length / main.length).toFixed(0)}%); never in 7 d: ${main.length - has7.length}`);
  const pr = has24.map(prem); console.log(`   NO paid (24 h, size-weighted) − (1 − mid): mean ${x(pr.reduce((s, v) => s + v, 0) / pr.length)}¢, median ${x(med(pr))}¢, p25 ${x(med(pr, 0.25))}¢, p75 ${x(med(pr, 0.75))}¢, p90 ${x(med(pr, 0.9))}¢`);
  const me = main.filter(r => r.midErr !== undefined).map(r => r.midErr); console.log(`   |12-h "mid" − size-weighted trade price in that bucket|: median ${x(med(me))}¢, p75 ${x(med(me, 0.75))}¢, p90 ${x(med(me, 0.9))}¢ (n ${me.length}; ${main.length - me.length} markets had no trade in the bucket)`);
  const atPaid = k => r => (1 - r.y) - r[k] - r.fee;
  console.log('   same markets at the mid, 0¢      ', boot(has24, net(0)));
  console.log('   EDGE AT THE ASK: paid NO, 24 h   ', boot(has24, atPaid('paid24')), '  theme-clustered:', iv(boot(has24, atPaid('paid24'), r => r.theme)));
  console.log('   at first NO purchase within 7 d  ', boot(main.filter(r => r.first !== undefined), atPaid('first')), ` (median wait ${med(main.filter(r => r.first !== undefined).map(r => r.firstLagH)).toFixed(1)} h)`);
  console.log('   paid NO within 7 d (size-wtd)    ', boot(has7, atPaid('paid7')));
  console.log('   7 d paid, else mid + 5¢          ', boot(main, r => r.paid7 !== undefined ? atPaid('paid7')(r) : net(0.05)(r)));
  console.log('   exploratory (prereg excluded it wrongly — a taker SELL of YES hits the YES bid, which IS the NO ask): BUY NO or SELL YES, 24 h', boot(main.filter(r => r.wide24 !== undefined), atPaid('wide24')));
  const known = rows.filter(r => r.preVol >= 1000 && r.paid24 !== undefined);
  console.log('   VERDICT ROW: paid NO 24 h AND ≥ $1K traded before entry (any final volume), theme-clustered', boot(known, atPaid('paid24'), r => r.theme));
  console.log('                same, ≥ $5K before entry', boot(rows.filter(r => r.preVol >= 5000 && r.paid24 !== undefined), atPaid('paid24'), r => r.theme));
  HALF = Math.max(0, pr.reduce((s, v) => s + v, 0) / pr.length); askObs = has24;
  console.log('\nA5. DEPTH — USD of taker NO purchases in the 7 d after entry at ≤ paid + 2¢ (final ≥ $5K markets)');
  const dp = main.map(r => r.depth); console.log(`   per market: median $${med(dp).toFixed(0)}, p25 $${med(dp, 0.25).toFixed(0)}, p75 $${med(dp, 0.75).toFixed(0)}, p90 $${med(dp, 0.9).toFixed(0)}, mean $${(dp.reduce((s, v) => s + v, 0) / dp.length).toFixed(0)}`);
  const perMonth = obs.length / mo.size, capped = c => dp.reduce((s, v) => s + Math.min(c, 0.25 * v), 0) / dp.length;
  console.log(`   rule markets per entry month: ${perMonth.toFixed(0)}; at 25% of that NO flow: $${(perMonth * 0.25 * dp.reduce((s, v) => s + v, 0) / dp.length).toFixed(0)} / month uncapped (mean, driven by a few big markets); capped at $500 a market: $${(perMonth * capped(500)).toFixed(0)} / month; at $2,000: $${(perMonth * capped(2000)).toFixed(0)} / month`);
}

// ---- A7: an account, chronologically ----
function simulate(rows, { size, half, mark }) {
  const ev = []; for (const r of rows) { ev.push([r.t, 0, r]); ev.push([r.closedMs, 1, r]); }
  ev.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let cash = 1, peak = 1, maxDD = 0, trip = null, taken = 0, skipped = 0, lockedDays = 0; const open = new Map(), byTheme = new Map(), byEvent = new Set();
  const cost = r => 1 - r.p + half + r.fee;
  const equity = t => { let e = cash; for (const [r, sh] of open) { let px = cost(r); if (mark) { let m = r.p; for (const [tt, pp] of r.tape) { if (tt > t) break; m = pp; } px = 1 - m; } e += sh * px; } return e; };
  const path = [];
  for (const [t, kind, r] of ev) {
    if (kind === 1) { const sh = open.get(r); if (sh === undefined) continue; cash += sh * (1 - r.y); open.delete(r); byEvent.delete(r.event); byTheme.set(r.theme, byTheme.get(r.theme) - sh * cost(r)); lockedDays += sh * cost(r) * (r.closedMs - r.t) / DAY; }
    else {
      const e = equity(t), stake = size * e;
      if (byEvent.has(r.event) || (byTheme.get(r.theme) ?? 0) + stake > 0.2 * e || cash < stake || r.closedMs <= r.t) { skipped++; continue; }
      const sh = stake / cost(r); cash -= stake; open.set(r, sh); byEvent.add(r.event); byTheme.set(r.theme, (byTheme.get(r.theme) ?? 0) + stake); taken++;
    }
    const e = equity(t); peak = Math.max(peak, e); const dd = 1 - e / peak; if (dd > maxDD) maxDD = dd; if (dd >= 0.15 && !trip) trip = new Date(t).toISOString().slice(0, 10);
    path.push([t, e]);
  }
  const yrs = (path.at(-1)[0] - path[0][0]) / (365 * DAY), end = path.at(-1)[1];
  return `final ${end.toFixed(3)} over ${yrs.toFixed(2)} y (CAGR ${(100 * (end ** (1 / yrs) - 1)).toFixed(1)}%), max drawdown ${(100 * maxDD).toFixed(1)}%, 15% switch ${trip ? 'TRIPS ' + trip : 'never trips'}, taken ${taken}, skipped ${skipped}, profit per dollar-year locked ${(100 * (end - 1) / (lockedDays / 365)).toFixed(1)}%`;
}
console.log(`\nA7. AN ACCOUNT, CHRONOLOGICALLY (one position per event, ≤ 20% of equity per theme, no leverage; NO bought at 1 − mid + ${x(HALF)}¢ + fee)`);
for (const size of [0.03, 0.01]) for (const mark of [false, true]) console.log(`   ${100 * size}% per position, ${mark ? 'marked to the 12-h mid' : 'carried at cost      '}:`, simulate(obs, { size, half: HALF, mark }));
console.log('   3%, marked, NO at mid + 3¢:', simulate(obs, { size: 0.03, half: 0.03, mark: true }));
// The shape the mean hides: an account started in each calendar month, 3%, marked.
const starts = [...mo.keys()].sort().slice(0, -4); let trips = 0; const dds = [];
for (const m of starts) { const s = simulate(obs.filter(r => r.month >= m), { size: 0.03, half: HALF, mark: true }); if (/TRIPS/.test(s)) trips++; dds.push(Number(/drawdown ([\d.]+)/.exec(s)[1])); }
console.log(`   started in each of ${starts.length} entry months (3%, marked): switch trips in ${trips}; max drawdown range ${Math.min(...dds)}%–${Math.max(...dds)}%`);
// The sample is a cohort of END dates (2025-12-15 → 2026-12-14): before 2025-11 it holds only the long-dated part of what was open, so its
// early losses arrive without the short-dated wins. From 2025-11-01 every qualifying entry is present (until late-2026 entries ending in 2027 go missing, which flatters).
for (const size of [0.03, 0.01]) for (const mark of [false, true]) console.log(`   FAIR WINDOW, entries from 2025-11-01, ${100 * size}%, ${mark ? 'marked ' : 'at cost'}:`, simulate(obs.filter(r => r.t >= Date.parse('2025-11-01')), { size, half: HALF, mark }));
const held = obs.map(r => (r.closedMs - r.t) / DAY), w = obs.filter(r => r.y === 0), l = obs.filter(r => r.y === 1), md = a => a.sort((u, v) => u - v)[a.length >> 1];
console.log(`   days held: all median ${md(held).toFixed(0)}; NO wins ${md(w.map(r => (r.closedMs - r.t) / DAY)).toFixed(0)} (n ${w.length}); NO losses ${md(l.map(r => (r.closedMs - r.t) / DAY)).toFixed(0)} (n ${l.length})`);
